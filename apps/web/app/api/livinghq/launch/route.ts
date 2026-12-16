import type { NextRequest } from "next/server";

import { isLivingHQLoginEnabled } from "@calcom/features/auth/lib/livinghq";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Only a path on this site: never another host. */
function safePath(to: string | null): string {
  if (!to || !to.startsWith("/") || to.startsWith("//") || to.startsWith("/\\")) return "/bookings/upcoming";
  return to.slice(0, 300);
}

/**
 * Opens a Calendar session from a LivingHQ launch pass (?token=…), the way the Office's
 * Calendar button and the console's /calendar page arrive. It is a page, not a redirect,
 * because next-auth wants its CSRF token posted with the pass; it can sit in the Office's
 * pane (only /auth/* refuses frames). The pass works once and for a minute; it is never
 * sent anywhere else (no-referrer).
 */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const token = url.searchParams.get("token") ?? "";
  const to = safePath(url.searchParams.get("to"));
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  };
  if (!isLivingHQLoginEnabled() || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
    return new Response(page("This link has expired", "Open Calendar again from your LivingHQ office.", ""), { status: 400, headers });
  }
  const script = `(function(){
  var token=${JSON.stringify(token)}, to=${JSON.stringify(to)};
  function fail(){document.getElementById('t').textContent='This link has expired';document.getElementById('d').textContent='Open Calendar again from your LivingHQ office.';}
  fetch('/api/auth/csrf',{credentials:'same-origin'}).then(function(r){return r.json()}).then(function(d){
    var body=new URLSearchParams({csrfToken:d.csrfToken,token:token,callbackUrl:to,json:'true'});
    return fetch('/api/auth/callback/livinghq',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/x-www-form-urlencoded'},body:body});
  }).then(function(r){return r.json()}).then(function(d){
    var u=new URL(d&&d.url?d.url:to,location.href);
    if(u.searchParams.get('error')){fail();return}
    location.replace(to);
  }).catch(fail);
})();`.replace(/</g, "\\u003c");
  return new Response(page("Opening your calendar…", "Signing you in with LivingHQ.", script), { status: 200, headers });
}

function page(title: string, detail: string, script: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title></head>
<body style="margin:0;height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;background:#f6f6f4;color:#1c1c1c">
<div style="text-align:center;padding:24px"><h1 id="t" style="font-size:18px;margin:0 0 6px">${esc(title)}</h1><p id="d" style="margin:0;color:#666">${esc(detail)}</p></div>
${script ? `<script>${script}</script>` : ""}
</body></html>`;
}
