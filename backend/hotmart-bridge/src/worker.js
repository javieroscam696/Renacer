// Puente entre Hotmart y Zodiaco Cuantico.
//
// Que hace:
// 1) POST /webhook/hotmart -> Hotmart avisa aqui cuando alguien compra,
//    cancela o le reembolsan la suscripcion. Guardamos el estado por correo
//    en Workers KV.
// 2) GET  /check?email=... -> la app llama aqui para saber si ese correo
//    tiene una suscripcion activa, y desbloquea el contenido si es asi.
//
// El KV namespace se llama SUBS (ver wrangler.toml). La clave es el correo
// en minusculas, el valor es un JSON: { active, event, updatedAt, subscribedAt }.
// subscribedAt se guarda UNA SOLA VEZ (la primera vez que ese correo se
// activa) y nunca se vuelve a tocar, ni si cancela y se vuelve a suscribir
// despues: asi el contador de "dias desde que es miembro" sigue corriendo
// desde su suscripcion original, no se reinicia.

const ACTIVE_EVENTS = new Set([
  'PURCHASE_APPROVED',
  'PURCHASE_COMPLETE',
  'SUBSCRIPTION_REACTIVATED',
]);

const INACTIVE_EVENTS = new Set([
  'PURCHASE_CANCELED',
  'PURCHASE_REFUNDED',
  'PURCHASE_CHARGEBACK',
  'PURCHASE_EXPIRED',
  'PURCHASE_DELAYED',
  'SUBSCRIPTION_CANCELLATION',
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/webhook/hotmart') {
      return handleWebhook(request, env);
    }

    if (request.method === 'GET' && url.pathname === '/check') {
      return handleCheck(request, env);
    }

    return new Response('Not found', { status: 404 });
  },
};

async function handleWebhook(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch (err) {
    return new Response('Invalid JSON', { status: 400 });
  }

  const incomingToken =
    request.headers.get('X-Hotmart-Hottok') || payload.hottok || '';

  if (!env.HOTMART_HOTTOK || incomingToken !== env.HOTMART_HOTTOK) {
    return new Response('Unauthorized', { status: 401 });
  }

  const event = payload.event || '';
  const email = extractEmail(payload);

  if (!email) {
    return new Response('Missing buyer email', { status: 400 });
  }

  let active;
  if (ACTIVE_EVENTS.has(event)) {
    active = true;
  } else if (INACTIVE_EVENTS.has(event)) {
    active = false;
  } else {
    // Evento que no nos importa para el candado (ej. PIX generado, boleto
    // impreso, etc). Respondemos OK para que Hotmart no lo reintente.
    return new Response('Ignored event: ' + event, { status: 200 });
  }

  let subscribedAt = null;
  const existingRaw = await env.SUBS.get(email);
  if (existingRaw) {
    try {
      subscribedAt = JSON.parse(existingRaw).subscribedAt || null;
    } catch (err) {
      subscribedAt = null;
    }
  }
  if (active && !subscribedAt) {
    subscribedAt = Date.now();
  }

  await env.SUBS.put(
    email,
    JSON.stringify({ active, event, updatedAt: Date.now(), subscribedAt })
  );

  // Evento de compra real, server-side, hacia Meta (Conversions API). Esto es
  // lo que permite que los anuncios se optimicen hacia "quien de verdad paga"
  // y no solo hacia "quien hace clic" (el pixel del navegador nunca se entera
  // de la compra, porque el pago ocurre fuera de nuestro sitio, en Hotmart).
  // Si no esta configurado META_CAPI_ACCESS_TOKEN / META_PIXEL_IDS, no hace
  // nada (ver backend/hotmart-bridge/README.md).
  if (PURCHASE_EVENTS.has(event)) {
    try {
      await sendMetaPurchaseEvent({ payload, email, event, env });
    } catch (err) {
      // Nunca tumbar el webhook de Hotmart por un fallo al avisarle a Meta.
    }
  }

  return new Response('OK', { status: 200 });
}

// Subconjunto de ACTIVE_EVENTS que representa una compra real (no una mera
// reactivacion de una suscripcion ya contada antes).
const PURCHASE_EVENTS = new Set(['PURCHASE_APPROVED', 'PURCHASE_COMPLETE']);

async function sendMetaPurchaseEvent({ payload, email, event, env }) {
  const accessToken = env.META_CAPI_ACCESS_TOKEN;
  const pixelIds = (env.META_PIXEL_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  if (!accessToken || pixelIds.length === 0) return;

  const purchase = payload?.data?.purchase || {};
  const value = typeof purchase?.price?.value === 'number' ? purchase.price.value : undefined;
  const currency = purchase?.price?.currency_value || 'USD';
  const transactionId = purchase?.transaction || undefined;

  const hashedEmail = await sha256Hex(email);

  const eventPayload = {
    data: [
      {
        event_name: 'Purchase',
        event_time: Math.floor(Date.now() / 1000),
        event_id: transactionId, // evita contar dos veces si Hotmart reintenta el webhook
        action_source: 'system_generated',
        user_data: { em: [hashedEmail] },
        custom_data: {
          ...(value !== undefined ? { value, currency } : {}),
          content_name: 'zodiaco_cuantico_suscripcion',
        },
      },
    ],
  };

  await Promise.allSettled(
    pixelIds.map((pixelId) =>
      fetch(
        `https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(eventPayload),
        }
      )
    )
  );
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function handleCheck(request, env) {
  const url = new URL(request.url);
  const email = normalizeEmail(url.searchParams.get('email'));

  if (!email) {
    return json({ active: false });
  }

  const raw = await env.SUBS.get(email);
  if (!raw) {
    return json({ active: false });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return json({ active: false });
  }

  return json({ active: !!data.active, subscribedAt: data.subscribedAt || null });
}

function extractEmail(payload) {
  const candidate =
    payload?.data?.buyer?.email ||
    payload?.data?.subscriber?.email ||
    payload?.data?.subscription?.subscriber?.email ||
    '';
  return normalizeEmail(candidate);
}

function normalizeEmail(value) {
  return (value || '').toString().trim().toLowerCase();
}

function json(obj) {
  return new Response(JSON.stringify(obj), {
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
