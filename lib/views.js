'use strict';
/* DropSync server-rendered views — navy shell (#14283F / #2684FF, Inter),
 * matching Imran's other tools. Small inline scripts call the JSON API. */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function money(n) { return n == null ? '—' : '$' + Number(n).toFixed(2); }

const CSS = `
:root{--navy:#14283F;--blue:#2684FF;--ink:#1c2733;--mut:#5A6B7C;--line:#DCE4EE;--bg:#F4F7FB;--ok:#1E7A38;--bad:#B3261E;--warn:#B26A00}
*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,'Segoe UI',Arial,sans-serif;background:var(--bg);color:var(--ink)}
a{color:var(--blue);text-decoration:none}
.shell{display:flex;min-height:100vh}
.side{width:220px;background:var(--navy);color:#CFE0F2;padding:20px 0;flex-shrink:0}
.side .logo{font-size:19px;font-weight:800;color:#fff;padding:0 20px 4px}
.side .sub{font-size:11.5px;color:#8FB0D8;padding:0 20px 16px}
.side a{display:block;color:#CFE0F2;padding:9px 20px;font-size:14px}
.side a.on,.side a:hover{background:#1D3A5C;color:#fff}
.main{flex:1;padding:24px 28px;max-width:1180px}
h1{font-size:21px;margin:0 0 4px;color:var(--navy)}h2{font-size:16px;color:var(--navy);margin:22px 0 8px}
.sub{color:var(--mut);font-size:13px;margin-bottom:16px}
.card{background:#fff;border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px}
.stat{background:#fff;border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.stat .n{font-size:24px;font-weight:800;color:var(--navy)}.stat .l{font-size:12.5px;color:var(--mut)}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;background:#EEF3F9;color:var(--navy);padding:7px 9px;border:1px solid var(--line)}
td{padding:6px 9px;border:1px solid var(--line);vertical-align:top}
.btn{display:inline-block;background:var(--blue);color:#fff;border:0;border-radius:7px;padding:7px 14px;font-size:13.5px;cursor:pointer}
.btn.gray{background:#E7EDF4;color:var(--navy)}.btn.danger{background:var(--bad)}.btn.small{padding:4px 10px;font-size:12.5px}
input,select,textarea{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:7px;font-size:14px;margin:4px 0 10px;font-family:inherit}
label{font-size:12.5px;font-weight:600;color:var(--navy)}
.chip{display:inline-block;border-radius:20px;padding:1px 9px;font-size:11.5px;font-weight:700}
.chip.ok{background:#E4F6E9;color:var(--ok)}.chip.bad{background:#FDECEA;color:var(--bad)}.chip.warn{background:#FFF3D6;color:var(--warn)}.chip.mut{background:#EDF1F6;color:var(--mut)}
.msg{border-radius:8px;padding:10px 14px;margin-bottom:14px;font-size:13.5px}
.msg.ok{background:#E4F6E9;color:var(--ok)}.msg.err{background:#FDECEA;color:var(--bad)}
img.thumb{width:52px;height:52px;object-fit:cover;border-radius:6px}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
code{background:#EEF3F9;padding:1px 5px;border-radius:4px;font-size:12px}
.login-wrap{max-width:380px;margin:9vh auto}
.side .logout{padding:14px 20px}
/* Phone layout (Imran uses his iPhone): sidebar becomes a top bar with a
 * sideways-scrolling menu; wide tables scroll inside their card instead of
 * squeezing the whole page. Desktop is unchanged. */
@media (max-width:760px){
.shell{flex-direction:column}
.side{width:100%;padding:12px 0 0}
.side .logo{padding:0 16px 2px}
.side .sub{display:none}
.side .nav{display:flex;overflow-x:auto;-webkit-overflow-scrolling:touch;padding:0 8px 10px;gap:2px}
.side .nav a{display:inline-block;white-space:nowrap;padding:8px 12px;border-radius:7px}
.side .logout{padding:0 16px 12px}
.main{padding:16px 14px;max-width:none}
.row2{grid-template-columns:1fr}
.grid{grid-template-columns:repeat(2,1fr)}
.card{overflow-x:auto}
.card table{min-width:620px}
.login-wrap{margin:6vh auto;padding:0 14px}
h1{font-size:19px}
}
`;

function layout(user, active, title, body) {
  const nav = [
    ['/', 'dashboard', 'Dashboard'], ['/products', 'products', 'Products'], ['/import', 'import', 'Import'],
    ['/pricing', 'pricing', 'Pricing Rules'], ['/orders', 'orders', 'Orders'], ['/reviews', 'reviews', 'Review Queue'],
    ['/admin/providers', 'providers', 'Admin · Providers'], ['/admin/settings', 'settings', 'Admin · Settings'],
  ].map(([href, key, label]) => `<a href="${href}" class="${active === key ? 'on' : ''}">${label}</a>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · DropSync</title><link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800&display=swap" rel="stylesheet"><style>${CSS}</style></head>
<body><div class="shell"><div class="side"><div class="logo">DropSync</div><div class="sub">Dropshipping automation<br>${esc(user ? user.email : '')}</div><div class="nav">${nav}</div>
<div class="logout"><form method="post" action="/logout"><button class="btn gray small" type="submit">Log out</button></form></div></div>
<div class="main">${body}</div></div></body></html>`;
}

function loginPage(error) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Login · DropSync</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800&display=swap" rel="stylesheet"><style>${CSS}</style></head>
<body><div class="login-wrap"><div class="card"><h1>DropSync</h1><p class="sub">Sign in to your dropshipping console.</p>
${error ? `<div class="msg err">${esc(error)}</div>` : ''}
<form method="post" action="/login"><label>Email</label><input name="email" type="email" required>
<label>Password</label><input name="password" type="password" required>
<button class="btn" type="submit" style="width:100%">Sign in</button></form></div></div></body></html>`;
}

module.exports = { esc, money, layout, loginPage };
