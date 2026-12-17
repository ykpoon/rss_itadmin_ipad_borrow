// Isolated browser fixture: no real account, bookings, or Supabase requests.
(() => {
  const users = {
    a: { id: 'teacher-a', email: 'a@example.invalid' },
    b: { id: 'teacher-b', email: 'b@example.invalid' },
    admin: { id: 'admin', email: 'admin@example.invalid' }
  };
  let user = users[localStorage.getItem('reminder-test-user') || 'a'] || null;
  let authCallback;
  const db = {
    admins: [{ email: users.admin.email }],
    teachers: [
      { id: 'a', name: 'Teacher A', email: users.a.email, missed_count: 0 },
      { id: 'alias', name: 'Teacher A alias', email: users.a.email },
      { id: 'b', name: 'Teacher B', email: users.b.email }
    ],
    resources: [{ name: 'iPad', total_qty: 150 }, { name: 'Mobile', total_qty: 55 }],
    daily_adjustments: [],
    bookings: [
      { id: 'mine', teacher_name: 'Teacher A', date: '2026-11-03', lesson: 1, quantity: 12, class: '1A', device_type: 'iPad', status: 'pending', usage_type: 'basic' },
      { id: 'alias', teacher_name: 'Teacher A alias', date: '2026-11-04', lesson: 2, quantity: 5, class: '2A', device_type: 'Mobile', status: 'waiting', usage_type: 'basic' },
      { id: 'other', teacher_name: 'Teacher B', date: '2026-11-05', lesson: 3, quantity: 8, class: '3B', device_type: 'iPad', status: 'pending', usage_type: 'interactive' },
      { id: 'outside-week', teacher_name: 'Teacher A', date: '2026-11-12', lesson: 1, quantity: 99, class: '4A', device_type: 'iPad', status: 'pending', usage_type: 'basic' },
      { id: 'missed-this-week', teacher_name: 'Teacher A', date: '2026-11-02', lesson: 1, quantity: 20, class: '2A', device_type: 'iPad', status: 'missed' },
      { id: 'missed-alias', teacher_name: 'Teacher A alias', user_email: 'admin@example.invalid', date: '2026-11-03', lesson: 3, quantity: 10, class: '3B', device_type: 'Mobile', status: 'missed' },
      ...['2026-10-12', '2026-10-19', '2026-10-26'].map((date, i) => ({ id: 'missed-history-' + i, teacher_name: 'Teacher A', date, lesson: 1, quantity: 30, class: 'OLD', device_type: 'iPad', status: 'missed' }))
    ]
  };
  window.reminderTestDB = db;
  window.reminderTestReads = 0;
  window.reminderTestInserts = [];
  function from(table) {
    let filters = [], offset = 0, end = Infinity, dateFilter = '', inserted, updates, wantCount = false;
    const q = {
      select(_fields, options) { wantCount = options?.count === 'exact'; return q; }, order() { return q; },
      insert(rows) { inserted = rows; return q; },
      update(values) { updates = values; return q; },
      eq(k, v) { if(k === 'date') dateFilter = v; filters.push(b => b[k] === v); return q; },
      ilike(k, v) { filters.push(b => String(b[k]).toLowerCase() === v.toLowerCase()); return q; },
      gte(k, v) { filters.push(b => b[k] >= v); return q; },
      lte(k, v) { filters.push(b => b[k] <= v); return q; },
      in(k, values) { filters.push(b => values.includes(b[k])); return q; },
      range(a, b) { offset = a; end = b; return q; },
      then(resolve, reject) {
        window.reminderTestReads++;
        if (inserted) { db[table].push(...structuredClone(inserted)); reminderTestInserts.push(structuredClone(inserted)); }
        if (updates) db[table].filter(b=>filters.every(f=>f(b))).forEach(b=>Object.assign(b,updates));
        const matched = db[table]?.filter(b => filters.every(f => f(b))) || [];
        const result = { data: structuredClone(inserted || matched.slice(offset, end + 1)), error: null, count: wantCount ? matched.length : null };
        if (table === 'bookings' && window.listTestFailBookings) result.error = { message: '測試載入失敗' };
        const delay = table === 'bookings' ? window.listTestDelayByDate?.[dateFilter] || 0 : 0;
        return (delay ? new Promise(done => setTimeout(() => done(result), delay)) : Promise.resolve(result)).then(resolve, reject);
      }
    };
    return q;
  }
  const session = () => user ? { user } : null;
  window.emitReminderTestAuth = (event, key) => {
    user = users[key] || null;
    localStorage.setItem('reminder-test-user', key || 'none');
    authCallback(event, session());
  };
  const channel = { on() { return channel; }, subscribe() { return channel; } };
  const client = {
    from, channel: () => channel,
    rpc(name, _args, options) {
      const allowed = window.futureBookingTestAccess === true && user?.id === 'admin';
      if (name === 'ipad_can_view_future_bookings_v1') return Promise.resolve({ data: allowed, error: null });
      if (name === 'ipad_list_future_bookings_v1') return from('bookings').select('', options).gte('date', allowed ? '2027-01-01' : '9999-12-31');
      return Promise.resolve({ data: null, error: { message: 'Unexpected test RPC' } });
    },
    auth: {
      getSession: async () => ({ data: { session: session() }, error: null }),
      getUser: async () => ({ data: { user }, error: null }),
      onAuthStateChange(callback) {
        authCallback = callback;
        setTimeout(() => callback('INITIAL_SESSION', session()), 0);
        return { data: { subscription: { unsubscribe() {} } } };
      }
    }
  };
  window.supabase = { createClient: () => client };
})();
