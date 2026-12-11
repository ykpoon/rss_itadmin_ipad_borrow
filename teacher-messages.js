(function () {
  const inbox = document.getElementById('tab-messages');
  const board = inbox || document.getElementById('messages-section');
  if (!board) return;

  const table = () => window._supabase.from('teacher_admin_messages');
  const list = board.querySelector('[data-message-list]');
  const result = board.querySelector('[data-message-status]');
  const pager = board.querySelector('[data-message-pager]');
  const pageLabel = pager.querySelector('[data-message-page]');
  const previous = pager.querySelector('[data-message-previous]');
  const next = pager.querySelector('[data-message-next]');
  const filter = board.querySelector('#message-filter');
  const countBadge = document.getElementById('message-unread-count');
  const form = board.querySelector('#message-compose');
  const send = board.querySelector('#message-send');
  const submitStatus = board.querySelector('#message-submit-status');
  const timestamp = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const pageSize = 12;
  let viewer = null, generation = 0, loadVersion = 0, countVersion = 0;
  let page = 0, hasNext = false, sending = false;

  function say(element, content = '', isError = false) {
    if (!element) return;
    element.textContent = content;
    element.classList.toggle('message-error', isError);
  }

  function showPager(loading = false) {
    pager.classList.toggle('hidden', !page && !hasNext);
    pageLabel.textContent = `第 ${page + 1} 頁`;
    previous.disabled = loading || page === 0;
    next.disabled = loading || !hasNext;
  }

  function render(row) {
    const item = document.createElement('li');
    const top = document.createElement('div');
    top.className = 'message-item-heading';
    const title = document.createElement('h4');
    title.textContent = row.subject;
    const badge = document.createElement('span');
    badge.className = `message-state${row.is_read ? '' : ' message-state-unread'}`;
    badge.textContent = row.is_read ? '已讀' : '未讀';
    top.append(title, badge);
    const meta = document.createElement('div');
    meta.className = 'message-meta';
    if (inbox) {
      const sender = document.createElement('span');
      sender.textContent = row.sender_email;
      meta.append(sender);
    }
    const time = document.createElement('time');
    const date = new Date(row.created_at);
    if (Number.isFinite(date.getTime())) {
      time.dateTime = row.created_at;
      time.textContent = timestamp.format(date);
      meta.append(time);
    }
    const body = document.createElement('p');
    body.className = 'message-body';
    body.textContent = row.body;
    item.append(top, meta, body);
    if (inbox && !row.is_read) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'message-button';
      button.textContent = '標記已讀';
      button.addEventListener('click', () => markRead(row.id, button));
      item.append(button);
    }
    return item;
  }

  async function load(targetPage = page) {
    if (!viewer) return;
    const version = ++loadVersion;
    const mode = filter?.value;
    list.replaceChildren();
    list.setAttribute('aria-busy', 'true');
    say(result, '載入留言中…');
    showPager(true);
    try {
      const fields = inbox ? 'id,subject,body,sender_email,created_at,is_read' : 'id,subject,body,created_at,is_read';
      let query = table().select(fields).order('created_at', { ascending: false }).order('id', { ascending: false });
      if (!inbox) query = query.eq('sender_id', viewer.id);
      else if (mode !== 'all') query = query.eq('is_read', mode === 'read');
      const start = targetPage * pageSize;
      const { data, error } = await query.range(start, start + pageSize);
      if (version !== loadVersion) return;
      if (error) throw error;
      if (!data.length && targetPage > 0) return load(targetPage - 1);
      page = targetPage;
      hasNext = data.length > pageSize;
      list.replaceChildren(...data.slice(0, pageSize).map(render));
      say(result, data.length ? '' : mode === 'unread' ? '暫時未有未讀留言。' : '暫時未有留言。');
    } catch (_) {
      if (version !== loadVersion) return;
      page = 0;
      hasNext = false;
      say(result, '暫時未能載入留言，請重新整理再試。', true);
    } finally {
      if (version === loadVersion) {
        list.removeAttribute('aria-busy');
        showPager();
      }
    }
  }

  async function loadUnread() {
    if (!countBadge || !viewer) return;
    const version = ++countVersion;
    try {
      const { count, error } = await table().select('id', { count: 'exact', head: true }).eq('is_read', false);
      if (version !== countVersion) return;
      if (error) throw error;
      countBadge.textContent = count > 0 ? `${count} 未讀` : '';
      countBadge.classList.toggle('hidden', !count);
    } catch (_) {
      if (version === countVersion) countBadge.classList.add('hidden');
    }
  }

  async function markRead(id, button) {
    if (!inbox || !viewer) return;
    const stamp = generation;
    button.disabled = true;
    try {
      const { error } = await table().update({ is_read: true }).eq('id', id).eq('is_read', false);
      if (stamp !== generation) return;
      if (error) throw error;
      void load(page);
      void loadUnread();
    } catch (_) {
      if (stamp !== generation) return;
      say(result, '未能更新已讀狀態，請再試。', true);
      button.disabled = false;
    }
  }

  form?.addEventListener('submit', async event => {
    event.preventDefault();
    if (!viewer || sending) return;
    const subject = form.elements.subject.value.trim();
    const body = form.elements.body.value.trim();
    if (!subject || !body || subject.length > 80 || body.length > 2000) {
      say(submitStatus, '請填寫主旨同留言內容（主旨最多 80 字，內容最多 2,000 字）。', true);
      return;
    }
    const stamp = generation;
    sending = send.disabled = true;
    form.elements.subject.readOnly = form.elements.body.readOnly = true;
    say(submitStatus, '正在送出…');
    try {
      const { error } = await table().insert({ subject, body });
      if (stamp !== generation) return;
      if (error) {
        say(submitStatus, error.code === '42501'
          ? '請使用已登記嘅學校 Google 帳戶送出留言。'
          : '未能送出留言，內容已保留，請再試。', true);
        return;
      }
      form.reset();
      say(submitStatus, '已送出留言，管理員可以喺後台查閱。');
      void load(0);
    } catch (_) {
      if (stamp === generation) say(submitStatus, '未能送出留言，內容已保留，請再試。', true);
    } finally {
      if (stamp === generation) {
        sending = send.disabled = false;
        form.elements.subject.readOnly = form.elements.body.readOnly = false;
      }
    }
  });

  function open() {
    void load(0);
    void loadUnread();
  }

  function setViewer(user) {
    const nextViewer = user?.id ? user : null;
    if (viewer?.id === nextViewer?.id) return;
    viewer = nextViewer;
    generation++;
    loadVersion++;
    countVersion++;
    list.replaceChildren();
    list.removeAttribute('aria-busy');
    say(result);
    page = 0;
    hasNext = false;
    showPager();
    if (countBadge) {
      countBadge.textContent = '';
      countBadge.classList.add('hidden');
    }
    if (filter) filter.value = 'all';
    if (form) {
      form.reset();
      form.elements.subject.readOnly = form.elements.body.readOnly = false;
      send.disabled = sending = false;
      say(submitStatus);
      form.classList.toggle('hidden', !viewer);
      board.querySelector('#message-history').classList.toggle('hidden', !viewer);
      board.querySelector('#message-sign-in').classList.toggle('hidden', !!viewer);
    }
    if (viewer) {
      void loadUnread();
      if (!board.classList.contains('hidden')) void load(0);
    }
  }

  board.querySelector('[data-message-refresh]').addEventListener('click', open);
  filter?.addEventListener('change', () => load(0));
  previous.addEventListener('click', () => { if (page > 0) void load(page - 1); });
  next.addEventListener('click', () => { if (hasNext) void load(page + 1); });
  window.teacherMessages = { open, setViewer };
})();
