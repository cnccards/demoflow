/**
 * DemoFlow Embed Widget for cclosed.com
 * Usage: <script src="https://demoflow.onrender.com/embed.js"></script>
 */
(function(){
  // Inject styles
  const style=document.createElement('style');
  style.textContent=`
    .df-btn{position:fixed;bottom:28px;right:28px;z-index:99999;background:#2563EB;color:#fff;border:none;border-radius:50px;padding:14px 24px;font-size:14px;font-weight:700;cursor:pointer;box-shadow:0 4px 24px rgba(37,99,235,.5);display:flex;align-items:center;gap:8px;font-family:-apple-system,sans-serif;transition:transform .15s,box-shadow .15s;}
    .df-btn:hover{transform:translateY(-2px);box-shadow:0 8px 32px rgba(37,99,235,.6);}
    .df-overlay{position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:999998;display:flex;align-items:center;justify-content:center;padding:20px;font-family:-apple-system,sans-serif;}
    .df-modal{background:#0A1020;border:1px solid #1A2D4A;border-radius:20px;width:100%;max-width:420px;padding:32px;color:#E8EDF8;}
    .df-modal h2{margin:0 0 6px;font-size:20px;font-weight:800;}
    .df-modal p{margin:0 0 24px;color:#6B7280;font-size:13px;}
    .df-field{margin-bottom:14px;}
    .df-field label{display:block;font-size:11px;color:#6B7280;margin-bottom:5px;text-transform:uppercase;letter-spacing:.06em;}
    .df-field input,.df-field select{width:100%;box-sizing:border-box;background:#06091A;border:1px solid #1A2D4A;border-radius:8px;padding:11px 13px;color:#E8EDF8;font-size:13px;outline:none;}
    .df-submit{width:100%;background:#2563EB;color:#fff;border:none;border-radius:10px;padding:14px;font-size:14px;font-weight:700;cursor:pointer;margin-top:8px;}
    .df-submit:hover{background:#1D4ED8;}
    .df-submit:disabled{opacity:.6;cursor:not-allowed;}
    .df-close{position:absolute;top:16px;right:16px;background:none;border:none;color:#6B7280;font-size:20px;cursor:pointer;line-height:1;}
    .df-success{text-align:center;padding:20px 0;}
    .df-success .df-check{font-size:48px;margin-bottom:16px;}
    .df-logo{display:flex;align-items:center;gap:8px;margin-bottom:24px;}
    .df-logo-icon{width:28px;height:28px;background:#2563EB;border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:12px;color:#fff;font-weight:700;}
  `;
  document.head.appendChild(style);

  // Create button
  const btn=document.createElement('button');
  btn.className='df-btn';
  btn.innerHTML='▶ Request a Demo';
  document.body.appendChild(btn);

  // Create modal
  let overlay=null;

  function openModal(){
    overlay=document.createElement('div');
    overlay.className='df-overlay';
    overlay.innerHTML=`
      <div class="df-modal" style="position:relative">
        <button class="df-close" id="df-close">✕</button>
        <div class="df-logo"><div class="df-logo-icon">▶</div><strong>DemoFlow</strong></div>
        <h2>See it in action</h2>
        <p>Get a personalized demo sent straight to your inbox.</p>
        <div class="df-field"><label>Your Name</label><input id="df-name" placeholder="Jane Smith" autocomplete="name"/></div>
        <div class="df-field"><label>Work Email</label><input id="df-email" type="email" placeholder="jane@company.com" autocomplete="email"/></div>
        <div class="df-field"><label>Company</label><input id="df-company" placeholder="Acme Inc."/></div>
        <div class="df-field"><label>Role</label>
          <select id="df-role">
            <option value="">Select your role...</option>
            <option>Sales Leader</option><option>Revenue Operations</option><option>Account Executive</option>
            <option>Sales Development</option><option>Founder / CEO</option><option>Marketing</option><option>Other</option>
          </select>
        </div>
        <button class="df-submit" id="df-submit">🚀 Send Me a Demo</button>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('#df-close').onclick=closeModal;
    overlay.onclick=e=>{if(e.target===overlay)closeModal();};
    overlay.querySelector('#df-submit').onclick=submitForm;
    setTimeout(()=>overlay.querySelector('#df-name').focus(),100);
  }

  function closeModal(){overlay&&overlay.remove();overlay=null;}

  async function submitForm(){
    const name=overlay.querySelector('#df-name').value.trim();
    const email=overlay.querySelector('#df-email').value.trim();
    const company=overlay.querySelector('#df-company').value.trim();
    const role=overlay.querySelector('#df-role').value;
    if(!name||!email||!company)return alert('Please fill in name, email and company.');
    const btn=overlay.querySelector('#df-submit');
    btn.disabled=true;btn.textContent='Sending…';
    try{
      const r=await fetch('https://demoflow.onrender.com/api/demo-request',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name,email,company,role,source:location.href})
      });
      const d=await r.json();
      if(d.ok){
        overlay.querySelector('.df-modal').innerHTML=`<div class="df-success"><div class="df-check">🎉</div><h2 style="margin:0 0 8px">You're on the list!</h2><p style="color:#6B7280;font-size:14px">We'll send your personalized demo to <strong style="color:#38BDF8">${email}</strong> shortly.</p></div>`;
        setTimeout(closeModal,4000);
      } else {btn.disabled=false;btn.textContent='🚀 Send Me a Demo';alert(d.error||'Something went wrong');}
    }catch(e){btn.disabled=false;btn.textContent='🚀 Send Me a Demo';alert('Could not connect. Try again.');}
  }

  btn.onclick=openModal;
})();
