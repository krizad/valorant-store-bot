// local escaping for the few dynamic values interpolated into the page
const escapeHtml = (value) =>
    String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

/**
 * Short bilingual landing page for the keep-alive server root.
 * No external assets: inline CSS + one inline script that fills the live
 * status pill from /api/status.
 */
export function renderHomePageHtml({ publicUrl = "" } = {}) {
    const safeUrl = escapeHtml(String(publicUrl));
    return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Valorant Store Check — Discord Bot</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; }
  body {
    min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #0f1923; color: #ece8e1; font-family: system-ui, "Segoe UI", Tahoma, sans-serif;
    padding: 24px;
  }
  .card {
    max-width: 640px; width: 100%; background: #141d28; border: 1px solid #2a3644;
    border-radius: 14px; padding: 32px;
  }
  h1 { font-size: 26px; letter-spacing: .5px; color: #ff4655; text-transform: uppercase; }
  h1 small { display: block; color: #8fa3b8; font-size: 13px; font-weight: 400; letter-spacing: 2px; margin-top: 4px; }
  p.desc { margin: 18px 0 6px; line-height: 1.65; font-size: 15px; }
  p.desc-th { color: #b8c4d0; font-size: 14px; line-height: 1.7; }
  .pill {
    display: inline-flex; align-items: center; gap: 8px; margin-top: 18px;
    background: #0f1923; border: 1px solid #2a3644; border-radius: 999px;
    padding: 7px 14px; font-size: 13px; color: #b8c4d0;
  }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #8fa3b8; }
  .dot.ok { background: #2ecc71; box-shadow: 0 0 8px rgba(46,204,113,.7); }
  .dot.down { background: #ff4655; }
  h2 { font-size: 12px; letter-spacing: 2px; text-transform: uppercase; color: #8fa3b8; margin: 26px 0 10px; }
  .cmds { display: flex; flex-wrap: wrap; gap: 8px; }
  .cmd {
    background: #1b2836; border: 1px solid #2a3644; border-radius: 7px;
    padding: 6px 11px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 13px; color: #dce6f0;
  }
  .cmd b { color: #ff4655; font-weight: 600; }
  .links { margin-top: 26px; display: flex; flex-wrap: wrap; gap: 10px; }
  a.btn {
    color: #ece8e1; text-decoration: none; font-size: 13px;
    background: #1b2836; border: 1px solid #2a3644; border-radius: 7px; padding: 8px 14px;
  }
  a.btn:hover { border-color: #ff4655; color: #ff4655; }
  footer { margin-top: 26px; color: #5c6d80; font-size: 12px; }
  a.plain { color: #8fa3b8; }
</style>
</head>
<body>
  <main class="card">
    <h1>Valorant Store Check<small>Discord Bot</small></h1>
    <p class="desc">Check your daily VALORANT store, night market, bundles and skin alerts right from Discord — no game client needed.</p>
    <p class="desc-th">ดูร้านค้าประจำวัน ตลาดกลางคืน ชุดสกิน และแจ้งเตือนสกินที่รอได้จากใน Discord โดยไม่ต้องเปิดเกม</p>
    <span class="pill"><span class="dot" id="dot"></span><span id="status">checking status…</span></span>
    <h2>Commands · คำสั่งหลัก</h2>
    <div class="cmds">
      <span class="cmd"><b>/shop</b> ร้านค้าวันนี้</span>
      <span class="cmd"><b>/nightmarket</b> ตลาดกลางคืน</span>
      <span class="cmd"><b>/bundles</b> ชุดสกิน</span>
      <span class="cmd"><b>/alerts</b> แจ้งเตือนสกิน</span>
      <span class="cmd"><b>/login</b> เข้าสู่ระบบ Riot</span>
      <span class="cmd"><b>/collection</b> คอลเลกชัน</span>
    </div>
    <h2>Links</h2>
    <div class="links">
      <a class="btn" href="/api/status">API Status (JSON)</a>
      <a class="btn" href="/health">Health Check</a>
      <a class="btn" href="/download/extension">Extension Download</a>
    </div>
    <footer>HTTP keep-alive active · <a class="plain" href="${safeUrl}">${safeUrl || "this instance"}</a></footer>
  </main>
  <script>
    fetch("/api/status").then(r => r.json()).then(s => {
      const dot = document.getElementById("dot");
      const el = document.getElementById("status");
      if (s && s.ok) {
        dot.classList.add("ok");
        el.textContent = "online · ping " + (s.discord.ping >= 0 ? s.discord.ping + " ms" : "—") +
          " · " + (s.discord.guilds ?? "?") + " servers · uptime " + Math.floor(s.uptime.seconds / 3600) + "h";
      } else {
        dot.classList.add("down");
        el.textContent = "starting / gateway not ready";
      }
    }).catch(() => { document.getElementById("status").textContent = "status unavailable"; });
  </script>
</body>
</html>`;
}
