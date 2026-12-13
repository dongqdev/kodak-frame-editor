// kodak-frame-editor — Cloudflare Worker 포팅 (온프레 Express 8003 → Worker + Assets + R2)
// 정적 프런트는 [assets]가 서빙하고, 이 Worker는 POST /api/send 한 곳만 처리한다.
//
// 원본(src/server.js) 대비 바뀐 점:
//  - 디스크/멀티파트 미들웨어(multer) 대신 request.formData()로 파싱(메모리 버퍼만 다룸 — 원본 정책 동일).
//  - R2는 aws-sdk 대신 네이티브 바인딩(env.KODAK_R2.put).
//  - 즉시 응답 후 백그라운드 작업은 ctx.waitUntil()로(원본의 "응답 먼저, R2·메일 뒤" 동작 보존).
//  - 레이트리밋은 in-memory Map 대신 네이티브 ratelimit 바인딩(IP 기준). 원본의 "하루 300장"
//    정확한 장수 카운트 대신 "IP당 분당 요청 상한"으로 근사(수신 도메인이 코닥 액자로 고정돼
//    스팸 발송기로 악용 불가라는 전제는 동일 — DECISIONS.md 참고).
//  - 메일 전송(sendPhotosToFrame)은 전송방식 '결정' 대기: RESEND_API_KEY가 있으면 Resend HTTP
//    API로 발송하고, 없으면 미설정으로 보고만 남긴다(R2 백업은 그래도 진행). SMTP 재사용 등
//    다른 전송방식을 고르면 이 모듈만 교체한다.

const FRAME_EMAIL_DOMAIN = 'mx1.kodakframes.com';
const DEFAULT_BATCH_MAX_BYTES = 20 * 1024 * 1024; // 20MB
const DEFAULT_BATCH_MAX_COUNT = 9;

function frameAddressFromId(frameId) {
  const id = String(frameId || '').trim();
  if (!/^\d{4,16}$/.test(id)) return null;
  return `${id}@${FRAME_EMAIL_DOMAIN}`;
}

function safeFilename(name) {
  return (name || 'photo.jpg').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100);
}

function kstTimestamp() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}${get('month')}${get('day')}${get('hour')}${get('minute')}`;
}

function splitIntoBatches(photos, maxBytes, maxCount) {
  const batches = [];
  let current = [];
  let currentSize = 0;
  for (const photo of photos) {
    const wouldExceedBytes = currentSize > 0 && currentSize + photo.bytes.length > maxBytes;
    const wouldExceedCount = current.length >= maxCount;
    if (wouldExceedBytes || wouldExceedCount) {
      batches.push(current);
      current = [];
      currentSize = 0;
    }
    current.push(photo);
    currentSize += photo.bytes.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function toBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// photos: [{ filename, bytes(Uint8Array), contentType }]
async function sendPhotosToFrame(photos, frameAddress, env) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    // 전송방식 미결정 상태: 실제 발송은 하지 않고 미설정으로 보고한다(R2 백업은 별개로 진행됨).
    return { configured: false, results: [] };
  }
  const from = env.MAIL_FROM || env.SENDER_EMAIL;
  if (!from) throw new Error('MAIL_FROM(발신 주소)가 설정돼 있지 않습니다.');

  const maxBytes = Number(env.MAIL_BATCH_MAX_BYTES || DEFAULT_BATCH_MAX_BYTES);
  const maxCount = Number(env.MAIL_BATCH_MAX_COUNT || DEFAULT_BATCH_MAX_COUNT);
  const batches = splitIntoBatches(photos, maxBytes, maxCount);

  const results = [];
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from,
          to: frameAddress,
          subject: `사진 업로드 (${batch.length}장, ${i + 1}/${batches.length})`,
          text: '디지털액자 자동 업로드용 메일입니다.',
          attachments: batch.map((p) => ({
            filename: p.filename,
            content: toBase64(p.bytes),
          })),
        }),
      });
      if (!resp.ok) {
        const body = await resp.text();
        results.push({
          batchIndex: i,
          count: batch.length,
          ok: false,
          error: `HTTP ${resp.status} ${body.slice(0, 200)}`,
        });
      } else {
        results.push({ batchIndex: i, count: batch.length, ok: true });
      }
    } catch (err) {
      results.push({ batchIndex: i, count: batch.length, ok: false, error: err.message });
    }
  }
  return { configured: true, results };
}

async function handleSend(request, env, ctx) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: '요청 형식이 올바르지 않습니다.' }, { status: 400 });
  }

  const fileEntries = form
    .getAll('photos')
    .filter((f) => typeof f === 'object' && 'arrayBuffer' in f);
  if (fileEntries.length === 0) {
    return Response.json({ error: '보낼 사진이 없습니다.' }, { status: 400 });
  }
  if (fileEntries.length > 60) {
    return Response.json({ error: '한 번에 보낼 수 있는 사진은 60장까지입니다.' }, { status: 400 });
  }

  const frameAddress = frameAddressFromId(form.get('frameId'));
  if (!frameAddress) {
    return Response.json(
      { error: '액자 번호를 숫자로 입력해 주세요 (액자 이메일 주소의 @ 앞부분).' },
      { status: 400 },
    );
  }

  // 레이트리밋(IP 기준). 수신 도메인이 코닥 액자로 고정이라 스팸 발송기 악용은 불가, 발송
  // 쿼터 독점만 막는 최소 상한.
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.SEND_LIMIT) {
    const { success } = await env.SEND_LIMIT.limit({ key: ip });
    if (!success) {
      return Response.json(
        { error: '잠시 후 다시 시도해 주세요 (단시간 요청이 많습니다).' },
        { status: 429 },
      );
    }
  }

  const ts = kstTimestamp();
  const photos = [];
  for (let i = 0; i < fileEntries.length; i++) {
    const f = fileEntries[i];
    const bytes = new Uint8Array(await f.arrayBuffer());
    photos.push({
      filename: `${i + 1}-${safeFilename(f.name)}`,
      bytes,
      contentType: f.type || 'image/jpeg',
    });
  }

  // 원본 동작: 접수 즉시 응답, R2 백업 + 메일 발송은 백그라운드.
  ctx.waitUntil(
    (async () => {
      const r2 = env.KODAK_R2;
      if (r2) {
        const r2Results = await Promise.allSettled(
          photos.map((p) =>
            r2.put(`kodak/${ts}_${p.filename}`, p.bytes, {
              httpMetadata: { contentType: p.contentType },
            }),
          ),
        );
        const fails = r2Results.filter((r) => r.status === 'rejected').length;
        if (fails > 0) console.error(`R2 업로드 실패 ${fails}/${photos.length}건`);
      }
      try {
        const mail = await sendPhotosToFrame(photos, frameAddress, env);
        if (!mail.configured) {
          console.warn(
            `메일 전송방식 미설정 — R2 백업만 완료. 수신예정 ${frameAddress}, 사진 ${photos.length}장`,
          );
        } else {
          const failed = mail.results.filter((r) => !r.ok);
          if (failed.length) console.error(`일부 이메일 발송 실패 (수신: ${frameAddress})`, failed);
          else
            console.log(
              `이메일 발송 완료: 사진 ${photos.length}장, ${mail.results.length}통, 수신 ${frameAddress}`,
            );
        }
      } catch (err) {
        console.error('메일 발송 오류', err.message);
      }
    })(),
  );

  return Response.json({ ok: true, accepted: photos.length });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/send' && request.method === 'POST') {
      return handleSend(request, env, ctx);
    }
    // 그 외 경로는 정적 에셋.
    return env.ASSETS.fetch(request);
  },
};
