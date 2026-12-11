'use strict';

const nodemailer = require('nodemailer');
const { query }  = require('../config/database');
const logger     = require('./logger');

// ─── Settings (all come from environment variables on Render) ────────────────
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const FROM      = process.env.EMAIL_FROM || 'ILLSTAR Studios <noreply@illstar.com>';
const REPLY_TO  = process.env.EMAIL_REPLY_TO || '';
// Where the links inside emails point (your website). APP_URL wins, otherwise
// FRONTEND_URL. A trailing slash is removed so links never contain "//".
const APP_URL   = (process.env.APP_URL || process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');

// ─── How emails are delivered ────────────────────────────────────────────────
// Render's free plan blocks the ports normal mail servers use (25/465/587),
// so Gmail/SMTP can never work there. When RESEND_API_KEY is set, emails go
// out through Resend's web API instead (an ordinary HTTPS request, which
// works everywhere). The old SMTP route stays as a fallback for local use.
const smtp = RESEND_API_KEY ? null : nodemailer.createTransport({
  host:   process.env.EMAIL_HOST   || 'smtp.gmail.com',
  port:   parseInt(process.env.EMAIL_PORT || '587'),
  secure: process.env.EMAIL_SECURE === 'true',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

// Resend allows about 2 requests a second. Sends are queued with a short gap
// so a burst (e.g. the "we're live" email to everyone who signed up) never
// trips that limit.
let pacing = Promise.resolve();
function paced(task) {
  const run = pacing.then(task);
  pacing = run.catch(() => {}).then(() => new Promise(r => setTimeout(r, 600)));
  return run;
}

async function sendViaResend({ to, subject, html }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
        'Content-Type':  'application/json',
        'User-Agent':    'illstar-backend/1.0',
      },
      body: JSON.stringify({
        from: FROM,
        to: [to],
        subject,
        html,
        ...(REPLY_TO ? { reply_to: REPLY_TO } : {}),
      }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || `Resend responded with status ${res.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Small helpers ───────────────────────────────────────────────────────────
// Customer-typed text (names, addresses, product names) goes into the email
// HTML, so it is escaped first.
function esc(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// Orders are stored in kwacha, so every amount in an email is shown in kwacha.
const money = n => 'K' + (parseFloat(n) || 0).toFixed(2);
const titleCase = s => String(s || '').replace(/\b\w/g, c => c.toUpperCase());

// ─── Shared branded wrapper ───────────────────────────────────────────────────
function branded(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <style>
    body { margin:0; padding:0; background:#0f0f0f; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; color:#f0f0f0; }
    .wrap { max-width:580px; margin:40px auto; background:#151515; border-radius:16px; overflow:hidden; }
    .header { background:#111; padding:28px 32px; text-align:center; border-bottom:1px solid #222; }
    .header h1 { margin:0; font-size:26px; letter-spacing:3px; color:#fff; }
    .header p  { margin:4px 0 0; font-size:12px; color:#888; letter-spacing:1px; text-transform:uppercase; }
    .body { padding:32px; }
    .body h2  { font-size:20px; margin:0 0 12px; }
    .body p   { font-size:14px; line-height:1.7; color:#ccc; margin:0 0 16px; }
    .btn { display:inline-block; padding:14px 32px; background:#ff2e2e; color:#fff !important;
           border-radius:8px; text-decoration:none; font-weight:700; font-size:14px;
           letter-spacing:0.5px; margin:8px 0 24px; }
    .divider { border:none; border-top:1px solid #2a2a2a; margin:24px 0; }
    .small { font-size:12px; color:#666; }
    .footer { padding:20px 32px; text-align:center; font-size:12px; color:#555; border-top:1px solid #1e1e1e; }
    table.items { width:100%; border-collapse:collapse; margin:16px 0; }
    table.items th { background:#1e1e1e; font-size:11px; text-transform:uppercase; letter-spacing:.06em;
                     padding:10px 12px; text-align:left; color:#888; }
    table.items td { padding:10px 12px; border-bottom:1px solid #1e1e1e; font-size:13px; }
    .total-row td { border:none; font-size:14px; }
    .total-row.grand td { font-weight:700; font-size:16px; color:#fff; border-top:1px solid #333; padding-top:14px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <h1>ILLSTAR</h1>
      <p>Studios</p>
    </div>
    <div class="body">
      ${body}
    </div>
    <div class="footer">
      © ${new Date().getFullYear()} ILLSTAR STUDIOS · Lusaka, Zambia<br>
      <a href="${esc(APP_URL)}" style="color:#555;">Visit the store</a>
    </div>
  </div>
</body>
</html>`;
}

// ─── Internal send + audit log ────────────────────────────────────────────────
async function send({ to, subject, html, type }) {
  if (!to) {
    logger.warn(`📧  Email skipped [${type}] — no recipient address`);
    return;
  }
  let status = 'sent';
  let errMsg = null;
  try {
    if (RESEND_API_KEY) {
      await paced(() => sendViaResend({ to, subject, html }));
    } else {
      await smtp.sendMail({ from: FROM, to, subject, html, ...(REPLY_TO ? { replyTo: REPLY_TO } : {}) });
    }
    logger.info(`📧  Email sent [${type}] → ${to}`);
  } catch (err) {
    status = 'failed';
    errMsg = err.message;
    logger.error(`📧  Email failed [${type}] → ${to}: ${err.message}`);
  }
  // Audit log (non-blocking)
  query(
    `INSERT INTO email_log (recipient, subject, type, status, error) VALUES (?, ?, ?, ?, ?)`,
    [to, subject, type, status, errMsg]
  ).catch(() => {});
}

// ─── PUBLIC API ───────────────────────────────────────────────────────────────

/**
 * Welcome email with a link that confirms the customer's email address.
 * The link opens the website, which confirms it automatically.
 */
async function sendVerification(user, token) {
  const link = `${APP_URL}/?verify_token=${encodeURIComponent(token)}`;
  await send({
    to: user.email,
    subject: 'Welcome to ILLSTAR — confirm your email',
    type: 'verify',
    html: branded('Confirm your email', `
      <h2>Welcome to ILLSTAR, ${esc(user.first_name)}!</h2>
      <p>Thanks for creating an account. Tap the button below to confirm your email address.</p>
      <a class="btn" href="${link}">Confirm Email</a>
      <hr class="divider">
      <p class="small">If you didn't create an account, you can safely ignore this email.</p>
      <p class="small">Or copy this link into your browser: ${link}</p>
    `),
  });
}

/**
 * Password-reset link. It opens the website on a "set a new password" screen.
 */
async function sendPasswordReset(user, token) {
  const link = `${APP_URL}/?reset_token=${encodeURIComponent(token)}`;
  await send({
    to: user.email,
    subject: 'Reset your ILLSTAR password',
    type: 'reset',
    html: branded('Password Reset', `
      <h2>Reset your password</h2>
      <p>Hi ${esc(user.first_name)}, we received a request to reset your password.</p>
      <a class="btn" href="${link}">Reset Password</a>
      <hr class="divider">
      <p class="small">This link expires in 1 hour. If you didn't request a reset, ignore this email — your password won't change.</p>
      <p class="small">Or copy this link into your browser: ${link}</p>
    `),
  });
}

/**
 * Sent the moment an order is placed. (The order is not "confirmed" yet —
 * that happens when you approve it in the admin dashboard, which sends the
 * separate "Order Confirmed" email below.)
 */
async function sendOrderConfirmation(order, items, user) {
  const itemRows = (items || []).map(i => {
    const name  = i.product_name || i.name || 'Item';
    const qty   = parseInt(i.qty) || 1;
    const total = i.line_total != null ? i.line_total : (parseFloat(i.price) || 0) * qty;
    return `
    <tr>
      <td>${esc(name)}</td>
      <td>${esc(i.size)} / ${esc(i.color)}</td>
      <td style="text-align:center">${qty}</td>
      <td style="text-align:right">${money(total)}</td>
    </tr>`;
  }).join('');

  const address = [order.ship_address, titleCase(order.ship_province), order.ship_country].filter(Boolean).join(', ');

  await send({
    to: order.ship_email || user?.email,
    subject: `ILLSTAR — we've received your order #${order.ref}`,
    type: 'order_confirm',
    html: branded('Order Received', `
      <h2>We've received your order 🎉</h2>
      <p>Hi ${esc(order.ship_first_name || 'there')}, thank you for shopping with ILLSTAR STUDIOS.</p>
      <p>We'll confirm your order as soon as your payment is verified, and email you again when it ships.</p>
      <table class="items">
        <thead>
          <tr>
            <th>Item</th><th>Variant</th>
            <th style="text-align:center">Qty</th>
            <th style="text-align:right">Amount</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>
      <table class="items">
        <tr class="total-row"><td>Subtotal</td><td style="text-align:right">${money(order.subtotal)}</td></tr>
        <tr class="total-row"><td>Shipping</td><td style="text-align:right">${order.is_pickup ? 'FREE (Pickup)' : money(order.shipping_cost)}</td></tr>
        <tr class="total-row grand"><td>Total</td><td style="text-align:right">${money(order.grand_total)} ZMW</td></tr>
      </table>
      <p><strong>Order Ref:</strong> #${esc(order.ref)}</p>
      <p><strong>Delivery Address:</strong> ${esc(address) || 'Pickup'}</p>
      <hr class="divider">
      <p class="small">Questions? WhatsApp us: +260 971 467 772 or DM <a href="https://www.instagram.com/illstarstudios" style="color:#888;">@illstarstudios</a></p>
    `),
  });
}

/**
 * Order-status update (confirmed, shipped, delivered, cancelled, refunded).
 */
async function sendOrderStatusUpdate(order, newStatus) {
  const statusMessages = {
    confirmed:  { emoji: '✅', title: 'Order Confirmed',   body: 'Your order has been confirmed and is being prepared.' },
    shipped:    { emoji: '📦', title: 'Order Shipped!',     body: 'Great news — your order is on its way!' },
    delivered:  { emoji: '🎉', title: 'Order Delivered',   body: 'Your order has been delivered. Enjoy!' },
    cancelled:  { emoji: '❌', title: 'Order Cancelled',   body: 'Your order has been cancelled. If you have questions, please contact us.' },
    refunded:   { emoji: '💳', title: 'Refund Processed',  body: 'Your refund has been processed. It may take 5–7 business days to appear.' },
  };
  const msg = statusMessages[newStatus] || { emoji: 'ℹ️', title: 'Order Update', body: `Your order status is now: ${newStatus}` };

  await send({
    to: order.ship_email,
    subject: `${msg.emoji} ILLSTAR Order #${order.ref} — ${msg.title}`,
    type: 'order_status',
    html: branded(msg.title, `
      <h2>${msg.emoji} ${esc(msg.title)}</h2>
      <p>Hi ${esc(order.ship_first_name || 'there')},</p>
      <p>${esc(msg.body)}</p>
      <p><strong>Order Ref:</strong> #${esc(order.ref)}</p>
      <hr class="divider">
      <p class="small">Questions? WhatsApp: +260 971 467 772 or DM @illstarstudios</p>
    `),
  });
}

/**
 * The "we're live" announcement, sent to everyone who signed up for the drop.
 */
async function sendSiteLiveEmail(email) {
  await send({
    to: email,
    subject: '🚀 THE WEBSITE IS LIVE NOW — ILLSTAR',
    type: 'site_live',
    html: branded("We're Live!", `
      <h2>🚀 THE WEBSITE IS LIVE NOW</h2>
      <p>The wait is over — ILLSTAR is officially open. Shop the drop before it's gone.</p>
      <a class="btn" href="${esc(APP_URL)}">Shop Now</a>
      <hr class="divider">
      <p class="small">You're receiving this because you signed up for drop notifications.</p>
    `),
  });
}

module.exports = {
  sendVerification,
  sendPasswordReset,
  sendOrderConfirmation,
  sendOrderStatusUpdate,
  sendSiteLiveEmail,
};