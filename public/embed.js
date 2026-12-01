/**
 * DemoFlow Video Bubble Widget
 * Usage: <script src="https://demoflow.onrender.com/embed.js"
 *                 data-video="YOUR_VIDEO_URL"
 *                 data-demo="YOUR_SHARE_PAGE_URL"
 *                 data-name="Rep Name"
 *                 data-delay="4"></script>
 *
 * All data-* attributes are optional. Without data-video, the widget
 * shows a text CTA bubble instead of a video bubble.
 */
(function(){
  const cfg={
    videoUrl:   document.currentScript&&document.currentScript.getAttribute('data-video')||'',
    demoUrl:    document.currentScript&&document.currentScript.getAttribute('data-demo')||'',
    repName:    document.currentScript&&document.currentScript.getAttribute('data-name')||'DemoFlow',
    delayMs:    parseInt((document.currentScript&&document.currentScript.getAttribute('data-delay'))||'4',10)*1000,
    apiBase:    'https://demoflow.onrender.com/api',
  };

  // ── Inject CSS ──
  const css=document.createElement('style');
  css.textContent=`
    .df-wrap{position:fixed;bottom:24px;right:24px;z-index:2147483647;font-family:-apple-system,'Inter',BlinkMacSystemFont,sans-serif;display:flex;flex-direction:column;align-items:flex-end;gap:12px;}
    /* Bubble */
    .df-bubble{position:relative;cursor:pointer;border-radius:16px;overflow:hidden;box-shadow:0 8px 40px rgba(0,0,0,.45);border:2.5px solid #2563EB;width:200px;animation:df-slideUp .5s cubic-bezier(.16,1,.3,1);}
    .df-bubble video{width:100%;display:block;border-radius:13px;}
    .df-bubble-cta{background:#0A1020;padding:14px 16px;display:flex;flex-direction:column;gap:4px;}
    .df-bubble-name{font-size:11px;color:#9CA3AF;font-weight:500;}
    .df-bubble-msg{font-size:13px;font-weight:700;color:#E8EDF8;line-height:1.35;}
    .df-bubble-dismiss{position:absolute;top:6px;right:6px;background:rgba(0,0,0,.55);border:none;color:#fff;border-radius:50%;width:22px;height:22px;cursor:pointer;font-size:11px;display:flex;align-items:center;justify-content:center;line-height:1;}
    /* CTA Buttons */
    .df-actions{display:flex;flex-direction:column;gap:7px;width:200px;animation:df-slideUp .5s .1s cubic-bezier(.16,1,.3,1) both;}
    .df-cta-primary{background:linear-gradient(135deg,#2563EB,#7C3AED);color:#fff;border:none;border-radius:10px;padding:11px 16px;font-size:13px;font-weight:700;cursor:pointer;width:100%;text-align:center;box-shadow:0 4px 20px rgba(37,99,235,.5);transition:transform .15s;}
    .df-cta-primary:hover{transform:translateY(-1px);}
    .df-cta-secondary{background:transparent;color:#9CA3AF;border:1px solid #1A2D4A;border-radius:10px;padding:8px 16px;font-size:12px;cursor:pointer;width:100%;text-align:center;transition:color .15s;}
    .df-cta-secondary:hover{color:#E8EDF8;}
    /* Text-only bubble (no video) */
    .df-text-bubble{background:#0A1020;border:1px solid #1A2D4A;border-radius:16px;padding:16px 18px;width:240px;box-shadow:0 8px 40px rgba(0,0,0,.45);animation:df-slideUp .5s cubic-bezier(.16,1,.3,1);position:relative;}
    .df-text-bubble-close{position:absolute;top:10px;right:10px;background:none;border:none;color:#6B7280;cursor:pointer;font-size:14px;line-height:1;}
    .df-text-bubble-icon{font-size:28px;margin-bottom:8px;}
    .df-text-bubble-title{font-size:14px;font-weight:800;color:#E8EDF8;margin-bottom:4px;}
    .df-text-bubble-sub{font-size:12px;color:#6B7280;margin-bottom:14px;line-height:1.5;}
    /* Lead capture modal */
    .df-overlay{position:fixed;inset:0;background:rgba(0,0,0,.75);z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:20px;font-family:-apple-system,'Inter',sans-serif;}
    .df-modal{background:#0A1020;border:1px solid #1A2D4A;border-radius:20px;width:100%;max-width:400px;padding:30px;color:#E8EDF8;position:relative;animation:df-slideUp .35s cubic-bezier(.16,1,.3,1);}
    .df-modal-logo{display:flex;align-items:center;gap:8px;margin-bottom:20px;}
    .df-modal-logo-icon{width:26px;height:26px;background:#2563EB;border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#fff;}
    .df-modal-logo-name{font-size:13px;font-weight:700;color:#E8EDF8;}
    .df-modal h2{margin:0 0 5px;font-size:19px;font-weight:800;}
    .df-modal-sub{color:#6B7280;font-size:12px;margin-bottom:22px;line-height:1.5;}
    .df-field{margin-bottom:12px;}
    .df-field label{display:block;font-size:10px;color:#6B7280;margin-bottom:4px;text-transform:uppercase;letter-spacing:.07em;font-weight:600;}
    .df-field input{width:100%;box-sizing:border-box;background:#06091A;border:1px solid #1A2D4A;border-radius:8px;padding:10px 12px;color:#E8EDF8;font-size:13px;outline:none;transition:border-color .15s;}
    .df-field input:focus{border-color:#2563EB;}
    .df-submit{width:100%;background:linear-gradient(135deg,#2563EB,#7C3AED);color:#fff;border:none;border-radius:10px;padding:13px;font-size:14px;font-weight:700;cursor:pointer;margin-top:6px;transition:opacity .15s;}
    .df-submit:hover{opacity:.9;}
    .df-submit:disabled{opacity:.5;cursor:not-allowed;}
    .df-modal-close{position:absolute;top:14px;right:16px;background:none;border:none;color:#6B7280;font-size:18px;cursor:pointer;}
    .df-success{text-align:center;padding:16px 0;}
    .df-success-icon{font-size:44px;margin-bottom:12px;}
    .df-success h2{margin:0 0 7px;font-size:18px;font-weight:800;}
    .df-success p{color:#6B7280;font-size:13px;line-height:1.6;}
    @keyframes df-slideUp{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:translateY(0)}}
    @media(max-width:480px){.df-wrap{bottom:12px;right:12px;}.df-bubble,.df-actions{width:160px;}.df-text-bubble{width:200px;}}
  `;
  document.head.appendChild(css);

  // ── State ──
  let wrap=null,dismissed=false,modalOpen=false;

  // Check session — only show once per session
  if(sessionStorage.getItem('df_widget_dismissed'))return;

  // ── Build widget ──
  function init(){
    wrap=document.createElement('div');
    wrap.className='df-wrap';
    document.body.appendChild(wrap);

    if(cfg.videoUrl){
      buildVideoBubble();
    } else {
      buildTextBubble();
    }
  }

  function buildVideoBubble(){
    // Video bubble
    const bubble=document.createElement('div');
    bubble.className='df-bubble';
    bubble.innerHTML=`
      <video src="${cfg.videoUrl}" autoplay muted loop playsinline style="width:100%;display:block;border-radius:13px 13px 0 0;max-height:140px;object-fit:cover;"></video>
      <div class="df-bubble-cta">
        <div class="df-bubble-name">${cfg.repName}</div>
        <div class="df-bubble-msg">Want to see a quick demo? 👋</div>
      </div>
      <button class="df-bubble-dismiss" title="Dismiss">✕</button>
    `;
    wrap.appendChild(bubble);

    // Action buttons
    const actions=document.createElement('div');
    actions.className='df-actions';
    actions.innerHTML=`
      <button class="df-cta-primary" id="df-watch">▶ Watch Demo</button>
      <button class="df-cta-secondary" id="df-nothanks">Not right now</button>
    `;
    wrap.appendChild(actions);

    bubble.querySelector('.df-bubble-dismiss').onclick=dismiss;
    actions.querySelector('#df-nothanks').onclick=dismiss;
    actions.querySelector('#df-watch').onclick=()=>cfg.demoUrl?window.open(cfg.demoUrl,'_blank'):openLeadModal();
    bubble.onclick=e=>{if(!e.target.classList.contains('df-bubble-dismiss'))cfg.demoUrl?window.open(cfg.demoUrl,'_blank'):openLeadModal();};
  }

  function buildTextBubble(){
    const bubble=document.createElement('div');
    bubble.className='df-text-bubble';
    bubble.innerHTML=`
      <button class="df-text-bubble-close" id="df-tb-close">✕</button>
      <div class="df-text-bubble-icon">👋</div>
      <div class="df-text-bubble-title">Want a personalized demo?</div>
      <div class="df-text-bubble-sub">See exactly how DemoFlow works for your team in under 5 minutes.</div>
      <button class="df-cta-primary" id="df-tb-watch" style="font-size:12px;padding:10px 14px;">▶ Watch Demo</button>
    `;
    wrap.appendChild(bubble);
    bubble.querySelector('#df-tb-close').onclick=dismiss;
    bubble.querySelector('#df-tb-watch').onclick=()=>cfg.demoUrl?window.open(cfg.demoUrl,'_blank'):openLeadModal();
  }

  function dismiss(){
    dismissed=true;
    sessionStorage.setItem('df_widget_dismissed','1');
    if(wrap){wrap.style.animation='df-slideUp .3s reverse';setTimeout(()=>wrap&&wrap.remove(),280);}
  }

  // ── Lead capture modal (fallback when no demoUrl) ──
  function openLeadModal(){
    if(modalOpen)return;
    modalOpen=true;
    const ov=document.createElement('div');
    ov.className='df-overlay';
    ov.innerHTML=`
      <div class="df-modal" id="df-modal-inner">
        <button class="df-modal-close" id="df-mc">✕</button>
        <div class="df-modal-logo"><div class="df-modal-logo-icon">▶</div><div class="df-modal-logo-name">DemoFlow</div></div>
        <h2>See it in action</h2>
        <div class="df-modal-sub">Drop your info and we'll send a personalized demo straight to your inbox.</div>
        <div class="df-field"><label>Your Name</label><input id="df-mn" placeholder="Jane Smith" autocomplete="name"/></div>
        <div class="df-field"><label>Work Email</label><input id="df-me" type="email" placeholder="jane@company.com" autocomplete="email"/></div>
        <div class="df-field"><label>Company</label><input id="df-mc2" placeholder="Acme Inc."/></div>
        <button class="df-submit" id="df-ms">🚀 Send My Demo</button>
      </div>
    `;
    document.body.appendChild(ov);
    ov.onclick=e=>{if(e.target===ov)closeLeadModal(ov);};
    ov.querySelector('#df-mc').onclick=()=>closeLeadModal(ov);
    ov.querySelector('#df-ms').onclick=()=>submitLead(ov);
    setTimeout(()=>ov.querySelector('#df-mn').focus(),80);
  }

  function closeLeadModal(ov){ov.remove();modalOpen=false;}

  async function submitLead(ov){
    const name=ov.querySelector('#df-mn').value.trim();
    const email=ov.querySelector('#df-me').value.trim();
    const company=ov.querySelector('#df-mc2').value.trim();
    if(!name||!email||!company){ov.querySelector('#df-mn').focus();return;}
    const btn=ov.querySelector('#df-ms');
    btn.disabled=true;btn.textContent='Sending…';
    try{
      const r=await fetch(`${cfg.apiBase}/demo-request`,{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name,email,company,source:location.href})
      });
      const d=await r.json();
      if(d.ok||d.board){
        ov.querySelector('#df-modal-inner').innerHTML=`
          <div class="df-success">
            <div class="df-success-icon">🎉</div>
            <h2>Demo on its way!</h2>
            <p>We're sending your personalized demo to<br><strong style="color:#38BDF8">${email}</strong>.<br>Check your inbox in a moment.</p>
          </div>`;
        setTimeout(()=>closeLeadModal(ov),4500);
        dismiss();
      } else {
        btn.disabled=false;btn.textContent='🚀 Send My Demo';
      }
    }catch(e){btn.disabled=false;btn.textContent='🚀 Send My Demo';}
  }

  // ── Delay then show ──
  setTimeout(init, cfg.delayMs);

})();
