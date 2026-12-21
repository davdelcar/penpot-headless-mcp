// Agent activity indicator for people using Penpot in their own browser.
// Served by the gateway at /activity.js and injected into Penpot's index.html
// by the reverse proxy (see README). It polls the gateway's /activity endpoint
// (same origin, through the proxy) and shows:
//   - on the file the agent is editing: a glowing frame around the window and
//     a pill "Un agente está editando este archivo";
//   - anywhere else: a pill naming the file the agent is working on;
//   - for a few seconds after it finishes: "Cambios del agente guardados".
(() => {
  if (window.__penpotAgentActivity) return;
  window.__penpotAgentActivity = true;
  const script = document.currentScript;
  const endpoint = new URL(script?.dataset.endpoint || 'headless-activity', script?.src || location.href).toString();
  const DONE_MS = 2500;

  const host = document.createElement('div');
  host.setAttribute('aria-live', 'polite');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
<style>
  :host { all: initial; }
  .frame { position: fixed; inset: 0; pointer-events: none; z-index: 2147483646; border-radius: 0;
    box-shadow: inset 0 0 0 3px rgba(124, 92, 255, .9), inset 0 0 28px rgba(124, 92, 255, .35);
    opacity: 0; transition: opacity .3s ease; animation: glow 1.6s ease-in-out infinite; }
  .frame.on { opacity: 1; }
  .pill { position: fixed; left: 50%; bottom: 20px; transform: translate(-50%, 12px); z-index: 2147483647;
    pointer-events: none; display: flex; align-items: center; gap: 10px; padding: 8px 14px 8px 10px;
    border-radius: 999px; background: #1F1B2E; color: #FFFFFF; box-shadow: 0 6px 24px rgba(0,0,0,.25);
    font: 600 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; letter-spacing: .01em;
    opacity: 0; transition: opacity .25s ease, transform .25s ease; white-space: nowrap; }
  .pill.on { opacity: 1; transform: translate(-50%, 0); }
  .dot { position: relative; width: 10px; height: 10px; border-radius: 50%; background: #9D86FF; flex: none; }
  .dot::after { content: ""; position: absolute; inset: -5px; border-radius: 50%; border: 2px solid #9D86FF;
    animation: ping 1.2s ease-out infinite; }
  .pill.done .dot { background: #3CCB7F; }
  .pill.done .dot::after { display: none; }
  .tool { font-weight: 400; color: #C9C2E8; }
  @keyframes ping { from { transform: scale(.5); opacity: .9; } to { transform: scale(1.6); opacity: 0; } }
  @keyframes glow { 0%, 100% { box-shadow: inset 0 0 0 3px rgba(124,92,255,.9), inset 0 0 18px rgba(124,92,255,.25); }
                    50% { box-shadow: inset 0 0 0 3px rgba(157,134,255,1), inset 0 0 42px rgba(124,92,255,.45); } }
  @media (prefers-reduced-motion: reduce) { .frame, .dot::after { animation: none; } }
</style>
<div class="frame"></div>
<div class="pill" role="status"><span class="dot"></span><span class="label"></span><span class="tool"></span></div>`;
  const frame = root.querySelector('.frame');
  const pill = root.querySelector('.pill');
  const label = root.querySelector('.label');
  const tool = root.querySelector('.tool');
  const mount = () => { if (!host.isConnected) document.body.appendChild(host); };

  // Penpot rewrites its URL after loading (route and parameter order vary by
  // version), so look for the file id anywhere in it.
  const isCurrentFile = id => Boolean(id) && decodeURIComponent(location.href).includes(id);
  const show = (state, text, detail) => {
    mount();
    pill.classList.toggle('on', state !== 'off');
    pill.classList.toggle('done', state === 'done');
    frame.classList.toggle('on', state === 'here');
    if (state !== 'off') { label.textContent = text; tool.textContent = detail || ''; }
  };

  let lastBusyFile = null;
  async function poll() {
    try {
      const response = await fetch(endpoint, { cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) throw new Error(String(response.status));
      const a = await response.json();
      const here = a.file && isCurrentFile(a.file.id);
      if (a.busy) {
        lastBusyFile = a.file;
        const secs = a.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(a.startedAt)) / 1000)) : 0;
        const detail = `· ${a.tool || 'trabajando'}${secs >= 2 ? ` · ${secs} s` : ''}`;
        if (here) show('here', 'Un agente está editando este archivo', detail);
        else show('elsewhere', `Un agente está trabajando en «${a.file?.name || 'otro archivo'}»`, detail);
      } else if (a.endedAt && Date.now() - Date.parse(a.endedAt) < DONE_MS && lastBusyFile) {
        show('done', here ? 'Cambios del agente guardados' : `Agente: cambios guardados en «${a.file?.name || ''}»`, '');
      } else {
        show('off');
      }
    } catch {
      show('off');
    }
    setTimeout(poll, document.hidden ? 5000 : 1000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', poll, { once: true });
  else poll();
})();
