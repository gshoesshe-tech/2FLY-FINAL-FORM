/* app.js — Supplier Tracker (orders + inventory, backward-compatible) */
(function(){
  const $ = (id)=>document.getElementById(id);
  const page = document.body?.dataset?.page || 'orders';

  const authError = $('authError');
  const showErr = (t)=>{
    if (authError){
      authError.textContent=t||'';
      authError.classList.remove('hidden');
    } else if (t) {
      console.error(t);
      alert(t);
    }
  };
  const hideErr = ()=>{
    if(!authError) return;
    authError.textContent='';
    authError.classList.add('hidden');
  };

  if (!window.supabase){ showErr('Supabase JS not loaded.'); return; }
  if (!window.__SUPABASE_URL__ || !window.__SUPABASE_ANON_KEY__){
    showErr('Missing Supabase keys. Paste them in index.html + orderpage.html + inventory.html.');
    return;
  }

  const supa = window.supabase.createClient(window.__SUPABASE_URL__, window.__SUPABASE_ANON_KEY__);
  const BUCKET = window.__ATTACHMENTS_BUCKET__ || 'order_attachments';

  let toastTimer = null;
  let shippingHidden = false;
  const money = (n)=>'₱'+Number(n||0).toLocaleString(undefined,{maximumFractionDigits:2});

  function showToast(msg){
    let el = document.getElementById('toast');
    if (!el){
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(()=>{ el.classList.remove('show'); }, 1400);
  }

  async function copyToClipboard(text){
    const t = String(text||'');
    if (!t){ showToast('Nothing to copy'); return; }
    try{
      if (navigator.clipboard && window.isSecureContext){
        await navigator.clipboard.writeText(t);
      } else {
        const ta = document.createElement('textarea');
        ta.value = t;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus(); ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      showToast('Copied ✅');
    } catch(e){
      showToast('Copy failed');
    }
  }

  function normalizeFbUrl(v){
    const s = String(v||'').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (/^www\./i.test(s)) return 'https://' + s;
    if (/^fb:\/\//i.test(s)) return s;
    if (s.startsWith('@')) return 'https://www.facebook.com/' + s.slice(1);
    if (/facebook\.com/i.test(s)) return 'https://' + s.replace(/^\/\/+/, '');
    return 'https://www.facebook.com/' + encodeURIComponent(s);
  }

  const fmtDMY = (s)=>{
    const v = String(s||'').trim();
    if (!v) return '';
    const m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return v;
    return `${m[3]}-${m[2]}-${m[1]}`;
  };

  async function ensureSession(){
    hideErr();
    const { data: { session }, error } = await supa.auth.getSession();
    if (error){ showErr(error.message); return null; }
    if (!session){ location.replace('./index.html'); return null; }

    const email = session.user?.email || 'Logged in';
    const userChip = $('userChip');
    if (userChip) userChip.textContent = email;

    const allow = Array.isArray(window.__ADMIN_EMAILS__) ? window.__ADMIN_EMAILS__ : [];
    const isAdmin = allow.map(x=>String(x).toLowerCase()).includes(String(email).toLowerCase());
    const adminDash = $('adminOnlyDashboard');
    if (adminDash) adminDash.classList.toggle('hidden', !isAdmin);
    return session;
  }

  async function logout(){
    await supa.auth.signOut();
    location.replace('./index.html');
  }

  async function uploadAttachment(file){
    if (!file) return null;
    const ext = (file.name.split('.').pop()||'jpg').toLowerCase().replace(/[^a-z0-9]/g,'');
    const path = `orders/${Date.now()}_${Math.random().toString(16).slice(2)}.${ext}`;
    const { error } = await supa.storage.from(BUCKET).upload(path, file, {
      cacheControl:'3600',
      upsert:false,
      contentType:file.type||'image/jpeg'
    });
    if (error) throw error;
    const { data } = supa.storage.from(BUCKET).getPublicUrl(path);
    return data?.publicUrl || path;
  }

  // ---------------- INVENTORY ----------------
  let inventoryItems = [];
  let inventoryLoaded = false;
  let inventoryEditId = null;

  function inventoryStatus(item){
    if (!item?.is_active) return 'inactive';
    const available = Number(item.on_hand_qty||0) - Number(item.reserved_qty||0);
    return available <= Number(item.low_stock_alert||0) ? 'low' : 'healthy';
  }

  async function safeLoadInventory(){
    try{
      const { data, error } = await supa
        .from('inventory_items')
        .select('*')
        .order('category', { ascending:true })
        .order('product_name', { ascending:true })
        .order('variant', { ascending:true })
        .order('size', { ascending:true });

      if (error){
        if (String(error.message||'').toLowerCase().includes('relation') || String(error.message||'').toLowerCase().includes('does not exist')){
          inventoryItems = [];
          inventoryLoaded = false;
          return;
        }
        throw error;
      }
      inventoryItems = Array.isArray(data) ? data : [];
      inventoryLoaded = true;
    } catch(e){
      console.warn('Inventory load skipped:', e?.message || e);
      inventoryItems = [];
      inventoryLoaded = false;
    }
  }

  function escapeHtml(s){
    return String(s ?? '')
      .replaceAll('&','&amp;')
      .replaceAll('<','&lt;')
      .replaceAll('>','&gt;')
      .replaceAll('"','&quot;')
      .replaceAll("'", '&#39;');
  }

  function inventoryOptionLabel(item){
    return `${item.product_name || 'Item'} — ${item.variant || 'Variant'} — ${item.size || 'Size'}`;
  }

  function getTrackedList(){ return $('trackedItemsList'); }

  function normalizeTrackedItems(input){
    if (!Array.isArray(input)) return [];
    return input.map((x)=>({
      inventory_id: x.inventory_id || null,
      product_name: String(x.product_name || '').trim(),
      variant: String(x.variant || '').trim(),
      size: String(x.size || '').trim(),
      qty: Number(x.qty || 0)
    })).filter(x=>x.qty > 0 && (x.inventory_id || x.product_name));
  }

  function trackedItemsFromUI(){
    const rows = [...document.querySelectorAll('.trackedRow')];
    return rows.map((row)=>{
      const sel = row.querySelector('.trackedInventorySelect');
      const qtyEl = row.querySelector('.trackedQty');
      const id = sel?.value || '';
      const item = inventoryItems.find(x => String(x.id) === String(id));
      return {
        inventory_id: id || null,
        product_name: item?.product_name || '',
        variant: item?.variant || '',
        size: item?.size || '',
        qty: Number(qtyEl?.value || 0)
      };
    }).filter(x => x.inventory_id && x.qty > 0);
  }

  function addTrackedItemRow(item = null){
    const list = getTrackedList();
    if (!list) return;

    const row = document.createElement('div');
    row.className = 'trackedRow';

    const options = ['<option value="">Select inventory item</option>']
      .concat(
        inventoryItems
          .filter(x=>x.is_active !== false)
          .map(x=>`<option value="${escapeHtml(x.id)}">${escapeHtml(inventoryOptionLabel(x))}</option>`)
      ).join('');

    row.innerHTML = `
      <div class="trackedGrid">
        <div>
          <label style="margin-top:0">Inventory Item</label>
          <select class="trackedInventorySelect">${options}</select>
        </div>
        <div>
          <label style="margin-top:0">Qty</label>
          <input class="trackedQty" type="number" min="1" step="1" value="${escapeHtml(item?.qty || 1)}" />
        </div>
        <div>
          <button type="button" class="btn small trackedRemoveBtn">Remove</button>
        </div>
      </div>
      <div class="trackedMeta">This row will deduct inventory when you save the order.</div>
    `;
    list.appendChild(row);

    const sel = row.querySelector('.trackedInventorySelect');
    if (item?.inventory_id) sel.value = item.inventory_id;
    row.querySelector('.trackedRemoveBtn').addEventListener('click', ()=>{
      row.remove();
      syncTrackedEmptyState();
    });
    syncTrackedEmptyState();
  }

  function syncTrackedEmptyState(){
    const list = getTrackedList();
    if (!list) return;
    const rows = [...list.querySelectorAll('.trackedRow')];
    const empty = list.querySelector('.trackedEmptyState');
    if (rows.length === 0){
      if (!empty){
        const el = document.createElement('div');
        el.className = 'trackedEmptyState trackedMeta';
        el.textContent = 'No tracked items yet.';
        list.appendChild(el);
      }
    } else if (empty){
      empty.remove();
    }
  }

  function populateTrackedItems(items){
    const list = getTrackedList();
    if (!list) return;
    list.innerHTML = '';
    normalizeTrackedItems(items).forEach(addTrackedItemRow);
    syncTrackedEmptyState();
  }

  async function adjustInventoryItems(items, orderType, direction){
    const tracked = normalizeTrackedItems(items);
    if (!tracked.length) return;
    if (!inventoryLoaded) await safeLoadInventory();
    if (!inventoryLoaded) throw new Error('Inventory table not found. Run the SQL setup first.');

    const field = String(orderType || '').toLowerCase() === 'mto' ? 'production_qty' : 'on_hand_qty';

    for (const entry of tracked){
      let item = inventoryItems.find(x => String(x.id) === String(entry.inventory_id));
      if (!item && entry.inventory_id){
        const { data, error } = await supa.from('inventory_items').select('*').eq('id', entry.inventory_id).maybeSingle();
        if (error) throw error;
        item = data;
      }
      if (!item) continue;

      const current = Number(item[field] || 0);
      const delta = Number(entry.qty || 0) * direction;
      const next = current + delta;
      if (next < 0){
        throw new Error(`Not enough ${field === 'production_qty' ? 'production' : 'on-hand'} stock for ${item.product_name} / ${item.variant} / ${item.size}.`);
      }

      const { error } = await supa
        .from('inventory_items')
        .update({ [field]: next })
        .eq('id', item.id);
      if (error) throw error;
      item[field] = next;
    }
  }

  async function restoreOldTrackedIfNeeded(oldOrder){
    if (!oldOrder) return;
    const items = normalizeTrackedItems(oldOrder.tracked_items);
    if (!items.length) return;
    const oldType = getOrderType(oldOrder);
    await adjustInventoryItems(items, oldType, +1);
  }

  async function deductNewTrackedIfNeeded(newItems, newType){
    const items = normalizeTrackedItems(newItems);
    if (!items.length) return;
    await adjustInventoryItems(items, newType, -1);
  }

  // ---------------- ORDERS ----------------
  let orders = [];
  let editingId = null;
  let activeTab = 'all';

  const inputCustomer = $('customer_name');
  const inputFb = $('fb_profile');
  const inputDetails = $('order_details');
  const inputAttach = $('attachment');
  const inputStatus = $('status');
  const inputDate = $('order_date');
  const inputDelivery = $('delivery_method');
  const inputOrderType = $('order_type');
  const inputShipment = $('shipment_date');
  const inputRelease = $('release_date');
  const releaseWrap = $('releaseWrap');
  const inputBalance = $('remaining_balance');
  const balanceWrap = $('balanceWrap');
  const inputPaidProd = $('paid_product');
  const inputPaidShip = $('paid_shipping');
  const inputNotes = $('notes');
  const form = $('orderForm');
  const formTitle = $('formTitle');
  const formMsg = $('formMsg');
  const btnClear = $('btnClear');
  const btnSave = $('btnSave');
  const btnRefresh = $('btnRefresh');
  const btnLogout = $('btnLogout');
  const orderList = $('orderList');
  const countLabel = $('countLabel');
  const search = $('search');
  const statusFilter = $('statusFilter');
  const dateFilter = $('dateFilter');
  const tabs = document.querySelectorAll('#tabs .tab');

  function getOrderType(o){
    const t = String(o?.order_type || '').toLowerCase();
    if (t === 'mto' || t === 'onhand') return t;
    return String(o?.delivery_method || '').toLowerCase() === 'mto' ? 'mto' : 'onhand';
  }

  function getDisplayDelivery(o){
    const d = String(o?.delivery_method || '').toLowerCase();
    if (d === 'jnt') return 'J&T';
    if (d === 'lalamove') return 'LALAMOVE';
    if (d === 'walkin') return 'WALK-IN';
    return d.toUpperCase() || 'J&T';
  }

  function isMTOOrder(o){ return getOrderType(o) === 'mto'; }

  function handleOrderTypeChange(){
    if (!inputOrderType || !inputPaidShip) return;
    const isMTO = inputOrderType.value === 'mto';
    if (releaseWrap) releaseWrap.classList.toggle('hidden', !isMTO);
    if (!isMTO && inputRelease) inputRelease.value = '';
    if (balanceWrap) balanceWrap.classList.toggle('hidden', !isMTO);
    if (!isMTO && inputBalance) inputBalance.value = '';

    if (inputDelivery.value === 'walkin'){
      inputPaidShip.value = '0';
      inputPaidShip.disabled = true;
    } else {
      inputPaidShip.disabled = false;
    }
  }

  function resetForm(){
    editingId = null;
    if (formTitle) formTitle.textContent = 'New Order';
    if (form) form.reset();
    if (inputShipment) inputShipment.value = '';
    if (inputRelease) inputRelease.value = '';
    if (inputBalance) inputBalance.value = '';
    if (inputStatus) inputStatus.value = 'pending';
    if (inputDelivery) inputDelivery.value = 'jnt';
    if (inputOrderType) inputOrderType.value = 'onhand';
    if (inputAttach) inputAttach.value = '';
    populateTrackedItems([]);
    handleOrderTypeChange();
    if (formMsg) formMsg.textContent = '—';
  }

  async function loadOrders(){
    if (!await ensureSession()) return;
    const { data, error } = await supa
      .from('orders')
      .select('*')
      .order('order_date', { ascending:false })
      .order('id', { ascending:false });

    if (error){
      showErr('Failed to load orders: ' + (error.message||error));
      return;
    }

    orders = Array.isArray(data) ? data : [];
    rebuildDateOptions();
    render();
  }

  function rebuildDateOptions(){
    if (!dateFilter) return;
    const current = dateFilter.value || 'all';
    const set = new Set();
    for (const o of orders){ if (o.order_date) set.add(o.order_date); }
    const sorted = Array.from(set).sort((a,b)=>String(b).localeCompare(String(a)));
    dateFilter.innerHTML = '<option value="all">All Dates</option>' + sorted.map(d=>`<option value="${d}">${d}</option>`).join('');
    dateFilter.value = sorted.includes(current) ? current : 'all';
  }

  function filtered(){
    const q = (search?.value||'').trim().toLowerCase();
    const st = statusFilter?.value || 'all';
    const dt = dateFilter?.value || 'all';

    return orders.filter(o=>{
      const orderType = getOrderType(o);
      const delivery = String(o.delivery_method||'').toLowerCase();

      if (activeTab !== 'all'){
        if (activeTab === 'mto' || activeTab === 'onhand'){
          if (orderType !== activeTab) return false;
        } else if (delivery !== activeTab) {
          return false;
        }
      }

      if (st !== 'all' && String(o.status||'').toLowerCase() !== st) return false;
      if (dt !== 'all' && String(o.order_date||'') !== dt) return false;
      if (!q) return true;

      const tracked = normalizeTrackedItems(o.tracked_items).map(x => `${x.product_name} ${x.variant} ${x.size} ${x.qty}`).join(' ');
      const hay = [o.order_id,o.customer_name,o.fb_profile,o.order_details,o.notes,tracked]
        .filter(Boolean).join(' ').toLowerCase();

      return hay.includes(q);
    });
  }

  function renderKPIs(){
    const el = (id)=>document.getElementById(id);
    if (el('kpiTotal')) el('kpiTotal').textContent = String(orders.length);

    const product = orders.reduce((a,o)=>a+Number(o.paid_product||0),0);
    const ship = orders.reduce((a,o)=>a+Number(o.paid_shipping||0),0);
    const total = product + ship;

    if (el('kpiProductRev')) el('kpiProductRev').textContent = money(product);
    if (el('kpiShipRev')) el('kpiShipRev').textContent = shippingHidden ? '•••' : money(ship);
    if (el('kpiTotalRev')) el('kpiTotalRev').textContent = shippingHidden ? money(product) : money(total);

    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const todayOrders = orders.filter(o=>String(o.order_date||'')===today);

    const uniq = new Set(todayOrders.map(o=>String(o.customer_name||'').trim().toLowerCase()).filter(Boolean));
    const todayProduct = todayOrders.reduce((a,o)=>a+Number(o.paid_product||0),0);
    const todayShip = todayOrders.reduce((a,o)=>a+Number(o.paid_shipping||0),0);
    const todayTotal = shippingHidden ? todayProduct : todayProduct + todayShip;

    if (el('kpiOrdersToday')) el('kpiOrdersToday').textContent = String(todayOrders.length);
    if (el('kpiCustomersToday')) el('kpiCustomersToday').textContent = String(uniq.size);
    if (el('kpiRevenueToday')) el('kpiRevenueToday').textContent = money(todayTotal);

    const counts = orders.reduce((acc,o)=>{
      const s = String(o.status||'pending').toLowerCase();
      acc[s] = (acc[s]||0)+1;
      return acc;
    },{});
    const set = (id,val)=>{ const x=el(id); if(x) x.textContent = String(val||0); };
    set('stPending', counts.pending);
    set('stProcessing', counts.processing);
    set('stShipped', counts.shipped);
    set('stDelivered', counts.delivered);
    set('stCancelled', counts.cancelled || counts.cancel || counts.canceled);

    const daysSelect = el('daysSelect');
    const daysLabel = el('daysLabel');
    const body = el('salesTableBody');
    if (!daysSelect || !daysLabel || !body) return;

    const days = Number(daysSelect.value || 7);
    daysLabel.textContent = String(days);

    const byDate = new Map();
    for (const o of orders){
      const key = o.order_date;
      if (!key) continue;
      if (!byDate.has(key)){
        byDate.set(key, { orders:0, customers:new Set(), prod:0, ship:0 });
      }
      const row = byDate.get(key);
      row.orders += 1;
      row.customers.add(String(o.customer_name||'').trim().toLowerCase());
      row.prod += Number(o.paid_product||0);
      row.ship += Number(o.paid_shipping||0);
    }

    const rows = [];
    const now = new Date();
    for (let i=0; i<days; i++){
      const dd = new Date(now);
      dd.setDate(now.getDate()-i);
      const key = `${dd.getFullYear()}-${String(dd.getMonth()+1).padStart(2,'0')}-${String(dd.getDate()).padStart(2,'0')}`;
      const rec = byDate.get(key) || { orders:0, customers:new Set(), prod:0, ship:0 };
      rows.push({
        date:key,
        orders:rec.orders,
        customers:rec.customers.size,
        prod:rec.prod,
        ship:rec.ship,
        total:shippingHidden ? rec.prod : rec.prod + rec.ship
      });
    }

    body.innerHTML = rows.map(r=>`
      <tr>
        <td style="padding:10px;border-bottom:1px solid rgba(35,48,85,.35)">${r.date}</td>
        <td style="padding:10px;text-align:right;border-bottom:1px solid rgba(35,48,85,.35)">${r.orders}</td>
        <td style="padding:10px;text-align:right;border-bottom:1px solid rgba(35,48,85,.35)">${r.customers}</td>
        <td style="padding:10px;text-align:right;border-bottom:1px solid rgba(35,48,85,.35)">${money(r.prod)}</td>
        <td style="padding:10px;text-align:right;border-bottom:1px solid rgba(35,48,85,.35)">${shippingHidden ? '•••' : money(r.ship)}</td>
        <td style="padding:10px;text-align:right;border-bottom:1px solid rgba(35,48,85,.35)">${money(r.total)}</td>
      </tr>
    `).join('');
  }

  function renderTrackedSummary(o){
    const items = normalizeTrackedItems(o.tracked_items);
    if (!items.length) return null;

    const wrap = document.createElement('div');
    wrap.className = 'details-preview';
    wrap.style.marginTop = '10px';
    wrap.innerHTML = `<strong style="color:var(--text)">Tracked Items</strong><br>` +
      items.map(it => `• ${escapeHtml(it.product_name)} / ${escapeHtml(it.variant)} / ${escapeHtml(it.size)} — ${Number(it.qty||0)} pcs`).join('<br>');
    return wrap;
  }

  function render(){
    const list = filtered();
    if (countLabel) countLabel.textContent = `${list.length} order${list.length===1?'':'s'}`;
    renderKPIs();

    if (!orderList) return;
    orderList.innerHTML = '';

    for (const o of list){
      const li = document.createElement('li');
      li.className = 'item';

      const left = document.createElement('div');
      const title = document.createElement('div');
      title.className='titleLine';

      const name = document.createElement('div');
      name.style.fontWeight='800';
      name.textContent = o.customer_name || '(No name)';

      const pill = (t, extra)=>{
        const s=document.createElement('span');
        s.className='pill '+(extra||'');
        s.textContent=t; return s;
      };

      title.appendChild(name);
      title.appendChild(pill(String(o.status||'pending').toUpperCase()));
      title.appendChild(pill('🚚 '+getDisplayDelivery(o)));
      title.appendChild(pill(getOrderType(o) === 'mto' ? 'MADE TO ORDER' : 'ON-HAND'));
      if (o.order_id) title.appendChild(pill(o.order_id,'accent'));

      const dateBlock = document.createElement('div');
      dateBlock.className = 'dateBlock';

      const isMTO = isMTOOrder(o);
      const rel = (o.release_date||'');
      const shipAt = (o.shipment_date||'');

      if (isMTO && rel){
        const line = document.createElement('div');
        line.className = 'dateLine release';
        line.innerHTML = `<span class="label">RELEASE DATE :</span><span class="val">${fmtDMY(rel)}</span>`;
        dateBlock.appendChild(line);
      }
      if (shipAt){
        const line = document.createElement('div');
        line.className = 'dateLine';
        line.innerHTML = `<span class="label">SHIPMENT DATE :</span><span class="val">${fmtDMY(shipAt)}</span>`;
        dateBlock.appendChild(line);
      }

      const bal = Number(o.remaining_balance || 0);
      if (isMTO && bal > 0){
        const line = document.createElement('div');
        line.className = 'dateLine balance';
        line.innerHTML = `<span class="label">BALANCE :</span><span class="val">${money(bal)}</span>`;
        dateBlock.appendChild(line);
      }

      if (dateBlock.childNodes.length){ left.appendChild(dateBlock); }

      const sub = document.createElement('div');
      sub.style.marginTop='6px';
      sub.style.color='var(--muted)';
      sub.style.fontSize='12px';
      const totalCollected = Number(o.paid_product||0) + (shippingHidden ? 0 : Number(o.paid_shipping||0));
      sub.textContent = [o.order_date?('📅 '+o.order_date):'', '💰 '+money(totalCollected)].filter(Boolean).join(' • ');
      left.appendChild(title);
      left.appendChild(sub);

      const trackedSummary = renderTrackedSummary(o);
      if (trackedSummary) left.appendChild(trackedSummary);

      const raw = (o.order_details || '').trim();
      const preview = document.createElement('div');
      preview.className = 'details-preview';
      preview.textContent = raw ? '🧾 Order form hidden — click Expand to view.' : '';

      const full = document.createElement('div');
      full.className = 'details-full';
      const pre = document.createElement('pre');
      pre.textContent = raw;
      full.appendChild(pre);

      if (raw){
        left.appendChild(preview);
        left.appendChild(full);
      }

      const notesRaw = (o.notes || '').trim();
      if (notesRaw){
        const nb = document.createElement('div');
        nb.className = 'notes-box';
        const nh = document.createElement('div');
        nh.className = 'notes-hd';
        const nl = document.createElement('div');
        nl.className = 'notes-lbl';
        nl.textContent = 'Private Notes';
        const nbtn = document.createElement('button');
        nbtn.className = 'btn small';
        nbtn.type = 'button';
        nbtn.textContent = 'Show notes';
        nh.appendChild(nl);
        nh.appendChild(nbtn);
        const nt = document.createElement('div');
        nt.className = 'notes-txt clamp';
        nt.textContent = notesRaw;
        let openNotes = false;
        nbtn.onclick = ()=>{
          openNotes = !openNotes;
          nt.classList.toggle('clamp', !openNotes);
          nbtn.textContent = openNotes ? 'Hide notes' : 'Show notes';
        };
        nb.appendChild(nh);
        nb.appendChild(nt);
        left.appendChild(nb);
      }

      const right = document.createElement('div');
      right.style.display='flex';
      right.style.gap='8px';
      right.style.flexWrap='wrap';
      right.style.justifyContent='flex-end';

      const st = String(o.status||'pending').toLowerCase();
      if (st === 'pending'){
        const q1 = document.createElement('button');
        q1.className = 'btn small';
        q1.type = 'button';
        q1.textContent = 'Mark as Processing';
        q1.onclick = ()=>quickUpdateStatus(o, 'processing');
        right.appendChild(q1);
      }
      if (st === 'pending' || st === 'processing'){
        const q2 = document.createElement('button');
        q2.className = 'btn small';
        q2.type = 'button';
        q2.textContent = 'Mark as Shipped';
        q2.onclick = ()=>quickUpdateStatus(o, 'shipped');
        right.appendChild(q2);
      }

      if ((o.fb_profile || '').trim()){
        const fb = document.createElement('a');
        fb.className = 'btn small';
        fb.href = normalizeFbUrl(o.fb_profile);
        fb.target = '_blank';
        fb.rel = 'noopener';
        fb.textContent = 'FB Profile';
        right.appendChild(fb);
      }

      if (raw){
        const copyBtn = document.createElement('button');
        copyBtn.className = 'btn small';
        copyBtn.type = 'button';
        copyBtn.textContent = 'Copy Order Details';
        copyBtn.onclick = ()=>copyToClipboard(raw);
        right.appendChild(copyBtn);

        const toggle = document.createElement('button');
        toggle.className = 'btn small';
        toggle.type = 'button';
        toggle.textContent = 'Expand';
        toggle.onclick = ()=>{
          const open = !full.classList.contains('show');
          full.classList.toggle('show', open);
          toggle.textContent = open ? 'Collapse' : 'Expand';
          if (open) full.scrollIntoView({ block:'nearest', behavior:'smooth' });
        };
        right.appendChild(toggle);
      }

      if (o.attachment_url){
        const a=document.createElement('a');
        a.className='btn';
        a.href=o.attachment_url;
        a.target='_blank';
        a.rel='noopener';
        a.textContent='View';
        right.appendChild(a);
      }

      const edit=document.createElement('button');
      edit.className='btn';
      edit.type='button';
      edit.textContent='Edit';
      edit.onclick=()=>startEdit(o);
      right.appendChild(edit);

      const del=document.createElement('button');
      del.className='btn danger';
      del.type='button';
      del.textContent='Delete';
      del.onclick=()=>deleteOrder(o);
      right.appendChild(del);

      li.appendChild(left);
      li.appendChild(right);
      orderList.appendChild(li);
    }
  }

  async function quickUpdateStatus(o, newStatus){
    try{
      if (!o || !o.id) return;
      if (!await ensureSession()) return;
      const { error } = await supa.from('orders').update({ status: newStatus }).eq('id', o.id);
      if (error) throw error;
      showToast('Updated ✅');
      await loadOrders();
    } catch(e){
      showErr(e?.message || String(e));
      showToast('Update failed');
    }
  }

  function startEdit(o){
    editingId = o.id;
    if (formTitle) formTitle.textContent = `Edit Order (${o.order_id || o.id})`;
    inputCustomer.value = o.customer_name || '';
    inputFb.value = o.fb_profile || '';
    inputDetails.value = o.order_details || '';
    inputStatus.value = o.status || 'pending';
    inputDate.value = o.order_date || '';
    inputDelivery.value = (String(o.delivery_method || '').toLowerCase() === 'mto' ? 'jnt' : (o.delivery_method || 'jnt'));
    inputOrderType.value = getOrderType(o);
    inputPaidProd.value = String(o.paid_product ?? '');
    inputPaidShip.value = String(o.paid_shipping ?? '');
    inputNotes.value = o.notes || '';
    if (inputShipment) inputShipment.value = o.shipment_date || '';
    if (inputRelease) inputRelease.value = o.release_date || '';
    if (inputBalance) inputBalance.value = (o.remaining_balance ?? '') === null ? '' : String(o.remaining_balance ?? '');
    populateTrackedItems(o.tracked_items);
    handleOrderTypeChange();
  }

  async function deleteOrder(o){
    if (!confirm(`Delete order ${o.order_id || o.id}?`)) return;
    try{
      await restoreOldTrackedIfNeeded(o);
      const { error } = await supa.from('orders').delete().eq('id', o.id);
      if (error) throw error;
      await safeLoadInventory();
      await loadOrders();
      resetForm();
      showToast('Deleted ✅');
    } catch (e){
      showErr(e?.message || 'Delete failed');
    }
  }

  async function saveOrder(ev){
    ev.preventDefault();
    if (formMsg) formMsg.textContent = 'Saving…';
    if (btnSave) btnSave.disabled = true;

    const trackedItems = trackedItemsFromUI();

    try{
      if (!await ensureSession()) return;
      const payload = {
        customer_name: inputCustomer.value.trim(),
        fb_profile: inputFb.value.trim() || null,
        order_details: inputDetails.value.trim(),
        paid_product: Number(inputPaidProd.value || 0),
        paid_shipping: Number(inputPaidShip.value || 0),
        status: inputStatus.value,
        order_date: inputDate.value || null,
        notes: inputNotes.value.trim() || null,
        delivery_method: inputDelivery.value,
        order_type: inputOrderType.value,
        tracked_items: trackedItems,
        shipment_date: inputShipment?.value || null,
        release_date: (inputOrderType.value === 'mto' ? (inputRelease?.value || null) : null),
        remaining_balance: (inputOrderType.value === 'mto' ? (inputBalance?.value === '' ? null : Number(inputBalance?.value || 0)) : null)
      };

      if (payload.delivery_method === 'walkin') payload.paid_shipping = 0;

      const file = inputAttach?.files?.[0] || null;
      if (file){ payload.attachment_url = await uploadAttachment(file); }

      const oldOrder = editingId ? orders.find(x => x.id === editingId) : null;
      if (oldOrder) await restoreOldTrackedIfNeeded(oldOrder);
      await deductNewTrackedIfNeeded(trackedItems, payload.order_type);

      let error;
      if (editingId){
        ({ error } = await supa.from('orders').update(payload).eq('id', editingId));
      } else {
        ({ error } = await supa.from('orders').insert(payload));
      }

      if (error) throw error;

      if (formMsg) formMsg.textContent = 'Saved ✅';
      await safeLoadInventory();
      await loadOrders();
      resetForm();
      showToast('Saved ✅');
    } catch(e){
      const oldOrder = editingId ? orders.find(x => x.id === editingId) : null;
      // Try to roll back restore/deduct best-effort
      try{
        if (oldOrder){
          await deductNewTrackedIfNeeded(normalizeTrackedItems(oldOrder.tracked_items), getOrderType(oldOrder));
        } else {
          await restoreOldTrackedIfNeeded({ tracked_items: trackedItems, order_type: inputOrderType.value, delivery_method: inputDelivery.value });
        }
      } catch(_){}
      showErr(e?.message || String(e));
      if (formMsg) formMsg.textContent = 'Save failed';
    } finally {
      if (btnSave) btnSave.disabled = false;
      if (inputAttach) inputAttach.value = '';
    }
  }

  function setActiveTab(val){
    activeTab = val;
    tabs.forEach(t=>t.classList.toggle('active', t.dataset.tab === val));
    render();
  }

  // ---------------- INVENTORY PAGE ----------------
  function updateInventoryKPIs(list){
    const total = list.length;
    const onHand = list.reduce((a,b)=>a+Number(b.on_hand_qty||0),0);
    const production = list.reduce((a,b)=>a+Number(b.production_qty||0),0);
    const reserved = list.reduce((a,b)=>a+Number(b.reserved_qty||0),0);
    const available = list.reduce((a,b)=>a+(Number(b.on_hand_qty||0)-Number(b.reserved_qty||0)),0);
    const low = list.filter(x=>inventoryStatus(x)==='low').length;
    if ($('kpiTotalVariants')) $('kpiTotalVariants').textContent = total;
    if ($('kpiOnHandUnits')) $('kpiOnHandUnits').textContent = onHand;
    if ($('kpiProductionUnits')) $('kpiProductionUnits').textContent = production;
    if ($('kpiReservedUnits')) $('kpiReservedUnits').textContent = reserved;
    if ($('kpiAvailableUnits')) $('kpiAvailableUnits').textContent = available;
    if ($('kpiLowStockVariants')) $('kpiLowStockVariants').textContent = low;
  }

  function filteredInventory(){
    const q = String($('inventorySearch')?.value || '').trim().toLowerCase();
    const cat = $('inventoryCategoryFilter')?.value || 'all';
    const st = $('inventoryStatusFilter')?.value || 'all';
    return inventoryItems.filter(item=>{
      if (cat !== 'all' && item.category !== cat) return false;
      if (st !== 'all' && inventoryStatus(item) !== st) return false;
      if (!q) return true;
      const hay = [item.category, item.product_name, item.variant, item.size, item.sku, item.notes].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function renderInventoryTable(){
    const tbody = $('inventoryTableBody');
    if (!tbody) return;
    const list = filteredInventory();
    updateInventoryKPIs(inventoryItems);

    if (!list.length){
      tbody.innerHTML = `<tr><td colspan="8" class="empty-state-cell">No inventory rows yet.</td></tr>`;
      return;
    }

    tbody.innerHTML = list.map(item=>{
      const available = Number(item.on_hand_qty||0) - Number(item.reserved_qty||0);
      const st = inventoryStatus(item);
      const klass = st === 'low' ? 'low' : st === 'inactive' ? 'off' : 'ok';
      const text = st === 'low' ? 'Low Stock' : st === 'inactive' ? 'Inactive' : 'Healthy';
      return `
        <tr>
          <td>${escapeHtml(item.product_name || '')}<div style="color:var(--muted);font-size:11px;margin-top:4px">${escapeHtml(item.category || '')}</div></td>
          <td>${escapeHtml(item.variant || '')} / ${escapeHtml(item.size || '')}${item.sku ? `<div style="color:var(--muted);font-size:11px;margin-top:4px">${escapeHtml(item.sku)}</div>` : ''}</td>
          <td>${Number(item.on_hand_qty||0)}</td>
          <td>${Number(item.production_qty||0)}</td>
          <td>${Number(item.reserved_qty||0)}</td>
          <td>${available}</td>
          <td><span class="status-pill ${klass}">${text}</span></td>
          <td>
            <button type="button" class="btn small inventory-edit" data-id="${item.id}">Edit</button>
          </td>
        </tr>
      `;
    }).join('');

    [...tbody.querySelectorAll('.inventory-edit')].forEach(btn=>{
      btn.addEventListener('click', ()=>{
        const item = inventoryItems.find(x => String(x.id) === String(btn.dataset.id));
        if (!item) return;
        inventoryEditId = item.id;
        $('inventoryId').value = item.id;
        $('invCategory').value = item.category || '';
        $('invProductName').value = item.product_name || '';
        $('invVariant').value = item.variant || '';
        $('invSize').value = item.size || '';
        $('invSku').value = item.sku || '';
        $('invNotes').value = item.notes || '';
        $('invOnHandQty').value = Number(item.on_hand_qty||0);
        $('invProductionQty').value = Number(item.production_qty||0);
        $('invReservedQty').value = Number(item.reserved_qty||0);
        $('invLowStockAlert').value = Number(item.low_stock_alert||0);
        $('invIsActive').checked = item.is_active !== false;
        window.scrollTo({ top:0, behavior:'smooth' });
      });
    });
  }

  function clearInventoryForm(){
    inventoryEditId = null;
    $('inventoryId').value = '';
    $('inventoryForm')?.reset();
    if ($('invOnHandQty')) $('invOnHandQty').value = 0;
    if ($('invProductionQty')) $('invProductionQty').value = 0;
    if ($('invReservedQty')) $('invReservedQty').value = 0;
    if ($('invLowStockAlert')) $('invLowStockAlert').value = 10;
    if ($('invIsActive')) $('invIsActive').checked = true;
  }

  async function saveInventory(ev){
    ev.preventDefault();
    const payload = {
      category: $('invCategory').value,
      product_name: $('invProductName').value.trim(),
      variant: $('invVariant').value.trim(),
      size: $('invSize').value.trim(),
      sku: $('invSku').value.trim() || null,
      notes: $('invNotes').value.trim() || null,
      on_hand_qty: Number($('invOnHandQty').value || 0),
      production_qty: Number($('invProductionQty').value || 0),
      reserved_qty: Number($('invReservedQty').value || 0),
      low_stock_alert: Number($('invLowStockAlert').value || 0),
      is_active: $('invIsActive').checked
    };

    try{
      let error;
      if (inventoryEditId){
        ({ error } = await supa.from('inventory_items').update(payload).eq('id', inventoryEditId));
      } else {
        ({ error } = await supa.from('inventory_items').insert(payload));
      }
      if (error) throw error;
      await safeLoadInventory();
      renderInventoryTable();
      clearInventoryForm();
      showToast('Inventory saved ✅');
    } catch(e){
      showErr(e?.message || 'Inventory save failed');
    }
  }

  async function deleteInventory(){
    if (!inventoryEditId){
      showToast('Select an inventory row first');
      return;
    }
    if (!confirm('Delete this inventory row?')) return;
    try{
      const { error } = await supa.from('inventory_items').delete().eq('id', inventoryEditId);
      if (error) throw error;
      await safeLoadInventory();
      renderInventoryTable();
      clearInventoryForm();
      showToast('Deleted ✅');
    } catch(e){
      showErr(e?.message || 'Delete failed');
    }
  }

  function exportInventoryCsv(){
    const rows = filteredInventory();
    const head = ['Category','Product Name','Variant','Size','SKU','On-hand','Production','Reserved','Available','Low Stock Alert','Active','Notes'];
    const body = rows.map(item=>{
      const available = Number(item.on_hand_qty||0) - Number(item.reserved_qty||0);
      return [
        item.category || '',
        item.product_name || '',
        item.variant || '',
        item.size || '',
        item.sku || '',
        item.on_hand_qty || 0,
        item.production_qty || 0,
        item.reserved_qty || 0,
        available,
        item.low_stock_alert || 0,
        item.is_active !== false ? 'Yes' : 'No',
        item.notes || ''
      ];
    });
    const csv = [head].concat(body).map(row => row.map(v => `"${String(v).replaceAll('"','""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type:'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `inventory_export_${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function initInventoryPage(){
    if (!await ensureSession()) return;
    await safeLoadInventory();
    renderInventoryTable();

    $('inventoryForm')?.addEventListener('submit', saveInventory);
    $('inventoryClearBtn')?.addEventListener('click', clearInventoryForm);
    $('inventoryDeleteBtn')?.addEventListener('click', deleteInventory);
    $('inventoryRefreshBtn')?.addEventListener('click', async()=>{ await safeLoadInventory(); renderInventoryTable(); showToast('Refreshed ✅'); });
    $('inventoryExportBtn')?.addEventListener('click', exportInventoryCsv);
    $('inventorySearch')?.addEventListener('input', renderInventoryTable);
    $('inventoryCategoryFilter')?.addEventListener('change', renderInventoryTable);
    $('inventoryStatusFilter')?.addEventListener('change', renderInventoryTable);

    supa.auth.onAuthStateChange((event)=>{
      if (event==='SIGNED_OUT') location.replace('./index.html');
    });
  }

  async function initOrdersPage(){
    if (!await ensureSession()) return;

    await safeLoadInventory();
    populateTrackedItems([]);

    $('btnAddTrackedItem')?.addEventListener('click', ()=>{
      if (!inventoryLoaded || inventoryItems.length === 0){
        showErr('No inventory rows found. Add inventory first in inventory.html, then come back and add tracked items.');
        return;
      }
      addTrackedItemRow();
    });

    if (btnLogout) btnLogout.addEventListener('click', logout);
    if (btnRefresh) btnRefresh.addEventListener('click', loadOrders);
    if (btnClear) btnClear.addEventListener('click', resetForm);
    if (form) form.addEventListener('submit', saveOrder);

    if (inputDelivery) inputDelivery.addEventListener('change', handleOrderTypeChange);
    if (inputOrderType) inputOrderType.addEventListener('change', handleOrderTypeChange);
    handleOrderTypeChange();

    if (search) search.addEventListener('input', render);
    if (statusFilter) statusFilter.addEventListener('change', render);
    if (dateFilter) dateFilter.addEventListener('change', render);

    const daysSelect = document.getElementById('daysSelect');
    if (daysSelect) daysSelect.addEventListener('change', render);

    const btnToggleShipping = document.getElementById('btnToggleShipping');
    if (btnToggleShipping){
      const sync = ()=>{ btnToggleShipping.textContent = shippingHidden ? 'Show 2FLY' : 'Hide 2FLY'; };
      sync();
      btnToggleShipping.addEventListener('click', ()=>{
        if (shippingHidden){
          const ok = confirm('Reveal 2FLY numbers? This will show 2FLY collected on screen.');
          if (!ok) return;
          shippingHidden = false;
        } else {
          shippingHidden = true;
        }
        sync();
        render();
      });
    }

    tabs.forEach(t=>t.addEventListener('click', ()=>setActiveTab(t.dataset.tab)));

    supa.auth.onAuthStateChange((event)=>{
      if (event==='SIGNED_OUT') location.replace('./index.html');
    });

    await loadOrders();
    resetForm();
  }

  if (page === 'inventory') initInventoryPage();
  else initOrdersPage();
})();
