import { useEffect, useMemo, useRef, useState } from 'react';
import JsBarcode from 'jsbarcode';

const AUTH_API = import.meta.env.VITE_AUTH_API || '';
const SUPPLY_API = import.meta.env.VITE_SUPPLY_API || '';

async function request(base, path, token, options = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers
    }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Request failed');
  return body;
}

function Barcode({ value }) {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current && value) JsBarcode(ref.current, value, { format: 'CODE128', height: 48, displayValue: true, fontSize: 11, margin: 4 });
  }, [value]);
  return <svg ref={ref} aria-label={`Barcode ${value}`} />;
}

function Login({ onLogin, error, busy }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  return (
    <main className="login-layout">
      <section className="login-story">
        <div className="brand brand-light"><span className="brand-mark">S</span> SUKALP <span className="brand-muted">/ SUPPLY</span></div>
        <div className="story-copy">
          <div className="eyebrow">SUPPLY CHAIN OPERATIONS</div>
          <h1>Every delivery,<br />in good hands.</h1>
          <p>One clear view from purchase order to receiving gate.</p>
        </div>
        <div className="story-footer">PROCUREMENT <span>—</span> DISPATCH <span>—</span> RECEIVING</div>
      </section>
      <section className="login-panel">
        <div className="login-box">
          <div className="eyebrow">WELCOME BACK</div>
          <h2>Sign in to your workspace</h2>
          <p className="muted">Use your organization-issued account.</p>
          <form onSubmit={(event) => { event.preventDefault(); onLogin(email, password); }}>
            <label>Email address<input type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@company.com" /></label>
            <label>Password<input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Your password" /></label>
            {error && <div className="alert">{error}</div>}
            <button className="button primary wide" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'} <span>→</span></button>
          </form>
          <div className="login-help">Need access? Contact your system administrator.</div>
        </div>
        <span className="copyright">SUKALP SUPPLY MANAGEMENT · 2026</span>
      </section>
    </main>
  );
}

function App() {
  const [session, setSession] = useState(() => {
    try { return JSON.parse(localStorage.getItem('scm-session') || 'null'); } catch { return null; }
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [users, setUsers] = useState([]);
  const [orders, setOrders] = useState([]);
  const [batches, setBatches] = useState([]);
  const [tab, setTab] = useState('overview');
  const [notice, setNotice] = useState('');
  const [scanValue, setScanValue] = useState('');
  const [scannedBatch, setScannedBatch] = useState(null);
  const [rejectReason, setRejectReason] = useState('');
  const [orderForm, setOrderForm] = useState({ supplierId: '', itemName: '', quantity: '' });
  const [userForm, setUserForm] = useState({ name: '', email: '', password: '', role: 'supplier' });
  const [batchForm, setBatchForm] = useState({ poId: '', quantity: '' });

  const role = session?.user?.role;
  const navItems = useMemo(() => role === 'admin'
    ? [['overview', 'Overview'], ['orders', 'Purchase orders'], ['users', 'User management']]
    : role === 'supplier'
      ? [['overview', 'Overview'], ['orders', 'Open orders'], ['batches', 'My batches']]
      : [['overview', 'Overview'], ['gate', 'Gate inspection']], [role]);

  async function loadData(activeSession = session) {
    if (!activeSession) return;
    const token = activeSession.token;
    if (activeSession.user.role === 'gate') {
      setOrders([]);
    } else {
      setOrders(await request(SUPPLY_API, '/api/orders', token));
    }
    const batchPath = activeSession.user.role === 'gate' ? '/api/gate/batches' : '/api/batches';
    setBatches(await request(SUPPLY_API, batchPath, token));
    if (activeSession.user.role === 'admin') setUsers(await request(AUTH_API, '/users', token));
  }

  useEffect(() => {
    if (session) loadData().catch((err) => setError(err.message));
  }, [session]);

  async function login(email, password) {
    setError('');
    setBusy(true);
    try {
      const result = await request(AUTH_API, '/auth/login', null, { method: 'POST', body: JSON.stringify({ email, password }) });
      localStorage.setItem('scm-session', JSON.stringify(result));
      setSession(result);
      setTab('overview');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function runAction(action, successMessage) {
    setNotice('');
    setError('');
    try {
      await action();
      await loadData();
      setNotice(successMessage);
    } catch (err) {
      setError(err.message);
    }
  }

  function logout() {
    localStorage.removeItem('scm-session');
    setSession(null);
    setError('');
  }

  async function scanBarcode(event) {
    event.preventDefault();
    setError('');
    try {
      setScannedBatch(await request(SUPPLY_API, `/api/gate/batches/barcode/${encodeURIComponent(scanValue.trim())}`, session.token));
    } catch (err) {
      setScannedBatch(null);
      setError(err.message);
    }
  }

  if (!session) return <Login onLogin={login} error={error} busy={busy} />;

  const openOrders = orders.filter((order) => order.status === 'open');
  const awaitingGate = batches.filter((batch) => batch.status === 'dispatched');
  const approvedCount = batches.filter((batch) => batch.status === 'approved').length;
  const pageTitle = navItems.find(([key]) => key === tab)?.[1] || 'Overview';

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">S</span><span>SUKALP<br /><small>SUPPLY MANAGEMENT</small></span></div>
        <div className="workspace-label">WORKSPACE</div>
        <div className="workspace-card"><span className="workspace-icon">⌂</span><span>Operations HQ<small>Global workspace</small></span><span className="chevron">⌄</span></div>
        <div className="nav-caption">OPERATIONS</div>
        <nav>{navItems.map(([key, label], index) => (
          <button key={key} className={`nav-item ${tab === key ? 'selected' : ''}`} onClick={() => setTab(key)}>
            <span className="nav-icon">{['◫', '▤', '♙'][index] || '◫'}</span>{label}
            {key === 'gate' && awaitingGate.length > 0 && <span className="nav-count">{awaitingGate.length}</span>}
          </button>
        ))}</nav>
        <div className="sidebar-bottom">
          <div className="system-status"><span className="status-dot" /> All systems operational</div>
          <div className="profile"><div className="avatar">{session.user.name.slice(0, 1).toUpperCase()}</div><div className="profile-name">{session.user.name}<small>{role}</small></div><button className="logout" onClick={logout} title="Sign out">↗</button></div>
        </div>
      </aside>
      <main className="main-panel">
        <header className="topbar"><div className="crumb">Operations <span>/</span> <b>{pageTitle}</b></div><div className="top-actions"><span className="today">● &nbsp; LIVE WORKSPACE</span><div className="top-avatar">{session.user.name.slice(0, 1).toUpperCase()}</div></div></header>
        <section className="content">
          <div className="page-heading"><div><div className="eyebrow">{role === 'gate' ? 'RECEIVING OPERATIONS' : role === 'supplier' ? 'SUPPLIER PORTAL' : 'PROCUREMENT CONTROL'}</div><h1>{tab === 'overview' ? `Good ${new Date().getHours() < 12 ? 'morning' : 'afternoon'}, ${session.user.name.split(' ')[0]}` : pageTitle}</h1><p>{tab === 'overview' ? 'Here’s what’s happening across your supply chain today.' : 'Manage supply chain activity and keep every handoff moving.'}</p></div><div className="date-chip">{new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date())}</div></div>
          {error && <div className="alert global-alert">{error}<button onClick={() => setError('')}>×</button></div>}
          {notice && <div className="success global-alert">{notice}<button onClick={() => setNotice('')}>×</button></div>}
          <div className="metric-grid">
            <Metric label={role === 'supplier' ? 'OPEN PURCHASE ORDERS' : 'OPEN PURCHASE ORDERS'} value={role === 'supplier' ? openOrders.length : orders.filter((o) => o.status === 'open').length} detail={role === 'supplier' ? 'Ready for batch planning' : 'Awaiting fulfillment'} icon="▤" tone="blue" />
            <Metric label={role === 'gate' ? 'AWAITING INSPECTION' : 'BATCHES IN TRANSIT'} value={awaitingGate.length} detail="Dispatched, pending gate" icon="⇢" tone="amber" />
            <Metric label="APPROVED BATCHES" value={approvedCount} detail="Received and verified" icon="✓" tone="green" />
            <Metric label="TOTAL BATCHES" value={batches.length} detail="Across all statuses" icon="▦" tone="violet" />
          </div>

          {tab === 'overview' && <Overview role={role} orders={orders} batches={batches} onNavigate={setTab} />}
          {tab === 'orders' && <OrdersView role={role} orders={orders} users={users} form={orderForm} setForm={setOrderForm} batchForm={batchForm} setBatchForm={setBatchForm} session={session} runAction={runAction} />}
          {tab === 'users' && <UsersView users={users} form={userForm} setForm={setUserForm} session={session} runAction={runAction} />}
          {tab === 'batches' && <BatchesView batches={batches} session={session} runAction={runAction} />}
          {tab === 'gate' && <GateView batches={batches} session={session} runAction={runAction} scanValue={scanValue} setScanValue={setScanValue} scannedBatch={scannedBatch} setScannedBatch={setScannedBatch} scanBarcode={scanBarcode} rejectReason={rejectReason} setRejectReason={setRejectReason} />}
        </section>
      </main>
    </div>
  );
}

function Metric({ label, value, detail, icon, tone }) {
  return <div className="metric-card"><div className={`metric-icon ${tone}`}>{icon}</div><div className="metric-label">{label}</div><div className="metric-value">{value}</div><div className="metric-detail">{detail}</div><span className="metric-spark">↗</span></div>;
}

function Overview({ role, orders, batches, onNavigate }) {
  const recent = role === 'admin' ? orders.slice(0, 5) : batches.slice(0, 5);
  return <div className="overview-grid">
    <section className="card recent-card"><div className="card-heading"><div><h2>{role === 'admin' ? 'Recent purchase orders' : 'Recent batches'}</h2><p>{role === 'admin' ? 'Latest procurement activity' : 'Your latest supply activity'}</p></div><button className="text-button" onClick={() => onNavigate(role === 'admin' ? 'orders' : role === 'gate' ? 'gate' : 'batches')}>View all <span>→</span></button></div>
      {recent.length === 0 ? <Empty text={role === 'admin' ? 'Purchase orders will appear here once created.' : 'Your latest activity will appear here.'} /> : <div className="table-wrap"><table><thead><tr><th>{role === 'admin' ? 'PURCHASE ORDER' : 'BATCH'}</th><th>{role === 'admin' ? 'SUPPLIER' : 'PURCHASE ORDER'}</th><th>QUANTITY</th><th>STATUS</th></tr></thead><tbody>{recent.map((item) => <tr key={item.id}><td><b>{role === 'admin' ? item.po_number : item.batch_number}</b><small>{role === 'admin' ? item.item_name : item.po_number}</small></td><td>{role === 'admin' ? item.supplier_name : item.item_name}</td><td>{role === 'admin' ? `${item.supplied_qty} / ${item.ordered_qty}` : item.quantity}</td><td><Status value={role === 'admin' ? item.status : item.status} /></td></tr>)}</tbody></table></div>}
    </section>
    <section className="card journey-card"><div className="card-heading"><div><h2>Delivery journey</h2><p>From order to verified receipt</p></div><span className="journey-status"><span className="status-dot" /> LIVE</span></div><div className="journey-line">
      {[['01', 'Purchase order', 'Created by procurement', 'done'], ['02', 'Batch dispatch', 'Supplier prepares & ships', batches.length ? 'done' : 'current'], ['03', 'Gate inspection', 'Scan, review & decide', batches.some((b) => b.status === 'dispatched') ? 'current' : 'pending'], ['04', 'Quantity received', 'Approved units added to PO', batches.some((b) => b.status === 'approved') ? 'done' : 'pending']].map(([number, title, text, state]) => <div className={`journey-step ${state}`} key={number}><span className="step-number">{state === 'done' ? '✓' : number}</span><div><b>{title}</b><small>{text}</small></div><span className="step-state">{state === 'done' ? 'DONE' : state === 'current' ? 'IN PROGRESS' : 'UP NEXT'}</span></div>)}
      </div></section>
  </div>;
}

function OrdersView({ role, orders, users, form, setForm, batchForm, setBatchForm, session, runAction }) {
  const supplierOrders = orders.filter((order) => order.status === 'open' && order.available_qty > 0);
  return <section className="card">
    {role === 'admin' && <div className="form-section"><div className="card-heading"><div><h2>Create a purchase order</h2><p>Assign a quantity of goods to an active supplier.</p></div></div><form className="inline-form" onSubmit={(event) => { event.preventDefault(); runAction(async () => { await request(SUPPLY_API, '/api/orders', session.token, { method: 'POST', body: JSON.stringify({ ...form, quantity: Number(form.quantity) }) }); setForm({ supplierId: '', itemName: '', quantity: '' }); }, 'Purchase order created.'); }}><label>Supplier<select required value={form.supplierId} onChange={(e) => setForm({ ...form, supplierId: e.target.value })}><option value="">Select supplier</option>{users.filter((user) => user.role === 'supplier' && user.active).map((user) => <option value={user.id} key={user.id}>{user.name} · {user.email}</option>)}</select></label><label>Item / description<input required value={form.itemName} onChange={(e) => setForm({ ...form, itemName: e.target.value })} placeholder="e.g. Stainless steel fasteners" /></label><label>Ordered quantity<input type="number" min="1" required value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} placeholder="0" /></label><button className="button primary">Create PO <span>→</span></button></form></div>}
    {role === 'supplier' && <div className="form-section"><div className="card-heading"><div><h2>Plan a batch</h2><p>Create a traceable batch against one of your open orders.</p></div></div><form className="inline-form" onSubmit={(event) => { event.preventDefault(); runAction(async () => { await request(SUPPLY_API, '/api/batches', session.token, { method: 'POST', body: JSON.stringify({ poId: batchForm.poId, quantity: Number(batchForm.quantity) }) }); setBatchForm({ poId: '', quantity: '' }); }, 'Batch created with a unique barcode.'); }}><label>Open purchase order<select required value={batchForm.poId} onChange={(e) => setBatchForm({ ...batchForm, poId: e.target.value })}><option value="">Select purchase order</option>{supplierOrders.map((order) => <option key={order.id} value={order.id}>{order.po_number} · {order.item_name} · {order.available_qty} available</option>)}</select></label><label>Batch quantity<input type="number" min="1" required value={batchForm.quantity} onChange={(e) => setBatchForm({ ...batchForm, quantity: e.target.value })} /></label><button className="button primary">Create batch <span>→</span></button></form></div>}
    <div className="card-heading list-heading"><div><h2>{role === 'supplier' ? 'Open purchase orders' : 'All purchase orders'}</h2><p>{orders.length} total orders</p></div></div>
    {orders.length === 0 ? <Empty text="No purchase orders yet." /> : <div className="table-wrap"><table><thead><tr><th>PO NUMBER</th><th>ITEM</th>{role === 'admin' && <th>SUPPLIER</th>}<th>ORDERED</th><th>RECEIVED</th><th>STATUS</th></tr></thead><tbody>{orders.map((order) => <tr key={order.id}><td><b>{order.po_number}</b><small>{new Date(order.created_at).toLocaleDateString()}</small></td><td>{order.item_name}</td>{role === 'admin' && <td>{order.supplier_name}</td>}<td>{order.ordered_qty}</td><td>{order.supplied_qty}</td><td><Status value={order.status} /></td></tr>)}</tbody></table></div>}
  </section>;
}

function UsersView({ users, form, setForm, session, runAction }) {
  return <section className="card">
    <div className="form-section"><div className="card-heading"><div><h2>Create a workspace account</h2><p>Supplier and gate users receive access to their assigned workspace only.</p></div></div><form className="inline-form user-form" onSubmit={(event) => { event.preventDefault(); runAction(async () => { await request(AUTH_API, '/users', session.token, { method: 'POST', body: JSON.stringify(form) }); setForm({ name: '', email: '', password: '', role: 'supplier' }); }, 'User account created. Share the temporary password securely.'); }}><label>Full name<input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Full name" /></label><label>Email<input type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="name@company.com" /></label><label>Initial password<input type="password" minLength="12" required value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="At least 12 characters" /></label><label>Role<select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}><option value="supplier">Supplier</option><option value="gate">Gate security</option></select></label><button className="button primary">Create account <span>→</span></button></form></div>
    <div className="card-heading list-heading"><div><h2>Team accounts</h2><p>{users.length} accounts in this workspace</p></div></div>
    <div className="table-wrap"><table><thead><tr><th>USER</th><th>EMAIL</th><th>ROLE</th><th>STATUS</th><th>CREATED</th></tr></thead><tbody>{users.map((user) => <tr key={user.id}><td><div className="table-user"><span className="mini-avatar">{user.name.slice(0, 1)}</span><b>{user.name}</b></div></td><td>{user.email}</td><td><span className="role-label">{user.role}</span></td><td><Status value={user.active ? 'active' : 'inactive'} /></td><td>{new Date(user.created_at).toLocaleDateString()}</td></tr>)}</tbody></table></div>
  </section>;
}

function BatchesView({ batches, session, runAction }) {
  return <section className="card"><div className="card-heading"><div><h2>Batch register</h2><p>Barcode-backed batches against your purchase orders.</p></div></div>  {batches.length === 0 ? <Empty text="Create a batch from an open purchase order to get started." /> : <div className="batch-grid">{batches.map((batch) => <article className="batch-card" key={batch.id}><div className="batch-top"><div><div className="eyebrow">{batch.po_number}</div><h3>{batch.batch_number}</h3></div><Status value={batch.status} /></div><p>{batch.item_name} · {batch.quantity} units</p>{batch.rejection_reason && <div className="notice-box">Rejection reason: {batch.rejection_reason}</div>}<div className="barcode-box"><Barcode value={batch.barcode} /></div><div className="barcode-code">{batch.barcode}</div>{batch.status === 'prepared' && <button className="button primary wide" onClick={() => runAction(() => request(SUPPLY_API, `/api/batches/${batch.id}/dispatch`, session.token, { method: 'POST' }), 'Batch dispatched. Present its barcode at the receiving gate.')}>Mark as dispatched <span>→</span></button>}</article>)}</div>}</section>;
}

function GateView({ batches, session, runAction, scanValue, setScanValue, scannedBatch, setScannedBatch, scanBarcode, rejectReason, setRejectReason }) {
  return <div className="gate-layout"><section className="card scanner-card"><div className="eyebrow">GATE CHECK-IN</div><h2>Inspect a delivery</h2><p>Scan the batch barcode or enter its code to retrieve delivery details.</p><form className="scan-form" onSubmit={scanBarcode}><span>▥</span><input autoFocus value={scanValue} onChange={(e) => setScanValue(e.target.value.toUpperCase())} placeholder="Scan or enter barcode" /><button className="button primary">Look up</button></form>
    {scannedBatch && <div className="inspection"><div className="inspection-header"><div><div className="eyebrow">BATCH DETAILS</div><h3>{scannedBatch.batch_number}</h3></div><Status value={scannedBatch.status} /></div><div className="inspection-details"><div><small>PURCHASE ORDER</small><b>{scannedBatch.po_number}</b></div><div><small>ITEM</small><b>{scannedBatch.item_name}</b></div><div><small>SUPPLIER</small><b>{scannedBatch.supplier_name}</b></div><div><small>DECLARED QUANTITY</small><b>{scannedBatch.quantity} units</b></div></div>{scannedBatch.rejection_reason && <div className="notice-box">Rejection reason: {scannedBatch.rejection_reason}</div>}{scannedBatch.status === 'dispatched' ? <div className="decision-area"><label>Rejection reason <span>(required only to reject)</span><input value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="Describe any issue found" /></label><div className="decision-buttons"><button className="button danger" onClick={() => runAction(async () => { await request(SUPPLY_API, `/api/gate/batches/${scannedBatch.id}/decision`, session.token, { method: 'POST', body: JSON.stringify({ decision: 'rejected', reason: rejectReason, barcode: scannedBatch.barcode }) }); setScannedBatch(null); setRejectReason(''); }, 'Rejection recorded. Batch status will update shortly.')}>Reject batch</button><button className="button approve" onClick={() => runAction(async () => { await request(SUPPLY_API, `/api/gate/batches/${scannedBatch.id}/decision`, session.token, { method: 'POST', body: JSON.stringify({ decision: 'approved', barcode: scannedBatch.barcode }) }); setScannedBatch(null); }, 'Approval recorded. Received quantity will update shortly.')}>✓ &nbsp; Approve delivery</button></div></div> : <div className="notice-box">This batch has already been processed. No further action is available.</div>}</div>}
    {!scannedBatch && <div className="scan-guidance"><span>⌁</span><b>Ready to scan</b><small>Barcode lookup will show the supplier, PO and declared quantity before you decide.</small></div>}
  </section><section className="card queue-card"><div className="card-heading"><div><h2>Gate queue</h2><p>{batches.filter((batch) => batch.status === 'dispatched').length} deliveries waiting for inspection</p></div><span className="queue-live"><span className="status-dot" /> LIVE</span></div>{batches.filter((batch) => batch.status === 'dispatched').length === 0 ? <Empty text="No dispatched batches are waiting at the gate." /> : batches.filter((batch) => batch.status === 'dispatched').map((batch) => <button className="queue-row" key={batch.id} onClick={() => { setScanValue(batch.barcode); setScannedBatch(batch); }}><span className="queue-code">▥</span><span className="queue-text"><b>{batch.batch_number}</b><small>{batch.po_number} · {batch.supplier_name}</small></span><span className="queue-qty">{batch.quantity} units</span></button>)}</section></div>;
}

function Status({ value }) {
  const normalized = value?.toLowerCase() || 'unknown';
  return <span className={`status-pill status-${normalized}`}><span />{normalized.replace('_', ' ')}</span>;
}

function Empty({ text }) {
  return <div className="empty-state"><span>◫</span><b>Nothing here yet</b><p>{text}</p></div>;
}

export default App;
