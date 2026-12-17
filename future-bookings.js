(function () {
  const panel = document.getElementById('tab-future-bookings');
  if (!panel) return;

  const el = id => document.getElementById(id);
  const tab = el('tabBtn-future-bookings');
  const form = el('future-bookings-filter');
  const from = el('future-bookings-from'), to = el('future-bookings-to');
  const output = el('future-bookings-rows'), status = el('future-bookings-status');
  const scroll = el('future-bookings-scroll'), pager = el('future-bookings-pager');
  const pageLabel = el('future-bookings-page'), previous = el('future-bookings-previous'), next = el('future-bookings-next');
  const pageSize = 40;
  const statusNames = {pending:'待取機', waiting:'候補中', borrowed:'借出中', returned:'已歸還', missed:'欠取機'};
  let viewerId = null, allowed = false, authVersion = 0, loadVersion = 0;
  let page = 0, lastPage = 0;

  function setStatus(message = '', error = false) {
    status.textContent = message;
    status.classList.toggle('message-error', error);
  }

  function hideRows(message = '', error = false) {
    output.replaceChildren();
    scroll.classList.add('hidden');
    pager.classList.add('hidden');
    setStatus(message, error);
  }

  function render(bookings) {
    const fragment = document.createDocumentFragment();
    const openThrough = window.bookingDateRules.maxDate;
    for (const booking of bookings) {
      const row = document.createElement('tr');
      const values = [window.schoolDates.format(booking.date), window.LESSON_NAMES[booking.lesson] || `第 ${booking.lesson} 節`,
        booking.teacher_name, [booking.class, booking.subject].filter(Boolean).join('／'), booking.room,
        booking.device_type === 'Mobile' ? '手機' : booking.device_type, booking.quantity == null ? '' : `${booking.quantity} 部`,
        statusNames[booking.status] || booking.status];
      values.forEach(value => {
        const cell = document.createElement('td');
        cell.textContent = value || '—';
        row.append(cell);
      });
      if (booking.date > openThrough) {
        const closed = document.createElement('span');
        closed.className = 'future-bookings-closed';
        closed.textContent = '尚未開放預約';
        row.firstChild.append(closed);
      }
      fragment.append(row);
    }
    output.replaceChildren(fragment);
  }

  async function load(targetPage = 0) {
    if (!allowed) return;
    const version = ++loadVersion;
    const startDate = from.value || from.min;
    const endDate = to.value;
    if (startDate < from.min || (endDate && endDate < startDate)) {
      hideRows('請選擇有效日期；結束日期不能早於開始日期。', true);
      return;
    }
    hideRows('正在載入借用記錄…');
    try {
      let query = window._supabase.from('bookings').select('id,date,lesson,teacher_name,class,subject,room,device_type,quantity,status', { count: 'exact' })
        .gte('date', startDate).order('date').order('lesson').order('id');
      if (endDate) query = query.lte('date', endDate);
      const offset = targetPage * pageSize;
      const { data, count, error } = await query.range(offset, offset + pageSize - 1);
      if (version !== loadVersion) return;
      if (error) throw error;
      if (targetPage > 0 && !data.length) return load(0);
      page = targetPage;
      lastPage = Math.max(0, Math.ceil(count / pageSize) - 1);
      if (!data.length) { setStatus('指定日期內未有借用記錄。'); return; }
      render(data);
      scroll.classList.remove('hidden');
      pager.classList.toggle('hidden', !lastPage);
      previous.disabled = page <= 0;
      next.disabled = page >= lastPage;
      pageLabel.textContent = `第 ${page + 1}／${lastPage + 1} 頁`;
      setStatus(`顯示第 ${offset + 1}–${offset + data.length} 筆，共 ${count} 筆借用記錄。`);
    } catch (_) {
      if (version === loadVersion) setStatus('未能載入借用記錄，請重新查閱。', true);
    }
  }

  function revoke() {
    allowed = false;
    loadVersion++;
    hideRows();
    tab.classList.add('hidden');
    if (!panel.classList.contains('hidden')) window.switchTab('tab-bookings');
  }

  async function setViewer(user) {
    const id = user?.id || null;
    const version = ++authVersion;
    if (viewerId !== id || !id) {
      form.reset();
      from.value = to.value = '';
      revoke();
    }
    viewerId = id;
    if (!id) return;
    try {
      const { data, error } = await window._supabase.rpc('ipad_can_view_future_bookings_v1');
      if (version !== authVersion) return;
      if (error || data !== true) { revoke(); return; }
      allowed = true;
      tab.classList.remove('hidden');
    } catch (_) {
      if (version === authVersion) revoke();
    }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void load(); });
  el('future-bookings-all').addEventListener('click', () => { from.value = to.value = ''; void load(); });
  previous.addEventListener('click', () => { if (page > 0) void load(page - 1); });
  next.addEventListener('click', () => { if (page < lastPage) void load(page + 1); });
  window.addEventListener('ipad:school-day-changed', () => { if (!panel.classList.contains('hidden')) void load(page); });
  window.futureBookings = { setViewer, isAllowed: () => allowed, open: () => load() };
})();
