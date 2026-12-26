import {icon, festivalIcon} from './icons.js'
import {DAY, MIN, MAX, pad, localISO, todayKey, shift, dateLabel, weekday, dateInMonth, calendarInfo, holidayPeriods, installLunarMonths} from './dates.js'

const $ = id => document.getElementById(id)
const icons = document.querySelectorAll('[data-icon]')
icons.forEach(el => { el.outerHTML = icon(el.dataset.icon) })
const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const tabs = Array.from(document.querySelectorAll('[data-view]'))
let view = 'calendar', selected = todayKey(), today = selected
let years = {}, days = {}, terms = {}, periods = []
let state = {events: [], email: '', mail: {}}
let editing = null, version = 0, toastTimer
const byDate = new Map()

function toast(message) {
  clearTimeout(toastTimer)
  $('toast').textContent = message
  $('toast').hidden = false
  toastTimer = setTimeout(() => $('toast').hidden = true, 3000)
}

async function request(url, method = 'GET', data) {
  let response
  try {
    response = await fetch(url, method === 'GET' ? {} : {
      method, body: JSON.stringify(data), headers: {'Content-Type': 'application/json'}
    })
  } catch {
    throw new Error('无法连接日历服务，请检查网络后重试。')
  }
  if (response.status === 401) {
    location.replace('/')
    throw new Error('请重新登录')
  }
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '操作失败，请再试一次')
  return result
}

function setState(data) {
  state = data
  byDate.clear()
  for (const item of state.events) {
    const [date, time] = localISO(item.start_at * 1000).split('T')
    item.date = date
    item.time = time
    if (!byDate.has(date)) byDate.set(date, [])
    byDate.get(date).push(item)
  }
  $('offline').hidden = true
}

async function refresh() {
  const token = ++version
  try {
    const data = await request('api/state')
    if (token !== version) return
    const old = JSON.stringify(state)
    setState(data)
    const now = todayKey()
    const changed = today !== now
    if (changed && selected === today) selected = now
    today = now
    if (changed || old !== JSON.stringify(state)) render()
    else if (view !== 'calendar') renderList()
    else if (byDate.has(selected)) renderAgenda()
  } catch {
    if (token === version) $('offline').hidden = false
  }
}

async function initialize() {
  try {
    const [schedule, solar, lunar] = await Promise.all([request('holidays.json'), request('terms.json'), request('lunar.json')])
    installLunarMonths(lunar.months)
    years = schedule.years
    terms = solar.days
    days = Object.assign({}, ...Object.values(years).map(y => y.days))
    periods = holidayPeriods(days)
    $('holiday-year').replaceChildren(...Object.keys(years).reverse().map(y => new Option(y + '年', y)))
    render()
    await refresh()
  } catch {
    $('offline').hidden = false
  }
}

function goTo(key) {
  if (key < MIN || key > MAX) return
  selected = key
  view = 'calendar'
  render()
}
function toMonth(year, month) {
  goTo(dateInMonth(year, month, +selected.slice(8)))
}
function stepMonth(offset) {
  toMonth(+selected.slice(0, 4), +selected.slice(5, 7) + offset)
}

function render() {
  tabs.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === view)
    btn.setAttribute('aria-pressed', btn.dataset.view === view)
  })
  $('calendar').hidden = view !== 'calendar'
  $('timeline').hidden = view === 'calendar'
  if (view !== 'calendar') return renderList()
  renderCalendar()
  renderAgenda()
  renderHolidays()
}

function renderCalendar() {
  const month = selected.slice(0, 7)
  const [y, m] = month.split('-').map(Number)
  $('month-title').innerHTML = '<b>' + y + '</b>年 <b>' + m + '</b>月'
  $('prev').disabled = month === MIN.slice(0, 7)
  $('next').disabled = month === MAX.slice(0, 7)
  const first = month + '-01'
  const offset = (new Date(first).getUTCDay() + 6) % 7
  const length = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const count = Math.max(35, Math.ceil((length + offset) / 7) * 7)
  const cells = []
  for (let i = 0; i < count; i++) {
    const key = shift(first, i - offset)
    const day = days[key], info = calendarInfo(key, terms)
    const total = byDate.get(key)?.length || 0
    const cls = ['day', !key.startsWith(month) && 'outside', i % 7 >= 5 && 'weekend', key === selected && 'selected', key === today && 'today', day?.type === 'work' && 'on-duty'].filter(Boolean)
    const sub = info.festival ? 'festival' : info.term ? 'term' : ''
    const badge = day ? '<b class="mark ' + day.type + '">' + (day.type === 'off' ? '休' : '班') + '</b>' : ''
    const label = [key, weekday(key), key === today && '今天', info.date, info.festival, info.term,
      day && day.name + (day.type === 'work' ? '调休上班' : '放假'), total && total + ' 条日程'].filter(Boolean).join(' ')
    cells.push('<button class="' + cls.join(' ') + '" data-date="' + key + '" aria-label="' + label + '" title="' + label + '" ' +
      'aria-pressed="' + (key === selected) + '" tabindex="' + (key === selected ? 0 : -1) + '"' + (key < MIN || key > MAX ? ' disabled' : '') + '>' +
      '<span class="number">' + +key.slice(8) + badge + '</span><span class="lunar ' + sub + '">' + info.label + '</span>' +
      (total ? '<span class="dots">' + '<em></em>'.repeat(Math.min(total, 3)) + '</span>' : '') + '</button>')
  }
  $('grid').classList.toggle('six', count === 42)
  $('grid').innerHTML = cells.join('')
}

function status(item) {
  if (!item.email) return ''
  if (item.sent_at) return '已发送提醒'
  if (item.start_at * 1000 <= Date.now()) return '已过期，未发送'
  if (!state.mail.configured) return '待配置发件邮箱'
  if (state.mail.clockError) return '云端提醒任务待恢复'
  if (item.attempts) return '发送失败，等待重试'
  return item.start_at * 1000 - Date.now() <= DAY ? '即将发送提醒' : '提前 1 天提醒'
}

function eventRow(item) {
  const past = item.start_at * 1000 <= Date.now()
  const email = status(item)
  return '<button class="event-row' + (past ? ' past' : '') + '" data-event="' + item.id + '">' +
    '<time>' + item.time + '</time><span class="event-info"><strong>' + esc(item.title) + '</strong>' +
    (item.note ? '<span>' + esc(item.note) + '</span>' : '') +
    (email ? '<small class="' + (!past && !item.sent_at && (!state.mail.configured || item.attempts) ? 'warning' : '') + '">' + icon('mail') + email + '</small>' : '') +
    '</span>' + icon('edit') + '</button>'
}

function empty(message, allowAdd = false) {
  return '<div class="empty"><img src="boat.png" alt=""><p>' + message + '</p>' +
    (allowAdd ? '<button class="soft" data-add>' + icon('plus') + '添加日程</button>' : '') + '</div>'
}

function renderAgenda() {
  const info = calendarInfo(selected, terms), day = days[selected]
  const events = byDate.get(selected) || []
  const isToday = selected === today
  $('day-title').innerHTML = dateLabel(selected) + '<span>' + weekday(selected) + '</span>' + (isToday ? '<b>今天</b>' : '')
  $('day-prev').disabled = selected === MIN
  $('day-next').disabled = selected === MAX
  const sub = [info.date && '农历' + info.date, info.year, info.festival, info.term, day && (day.type === 'off' ? '放假' : '调休上班')]
  $('day-subtitle').innerHTML = sub.filter(Boolean).map((s, i) => i > 1 ? '<strong>' + s + '</strong>' : s).join('<span>·</span>')
  if (events.length === 0) {
    $('agenda').innerHTML = empty(isToday ? '今天还没有日程' : '这一天没有日程', true)
    return
  }
  const scrollTop = $('day-events')?.scrollTop || 0
  $('agenda').innerHTML = '<div class="agenda-label"><span>当日日程 · ' + events.length + '</span>' +
    '<button class="link" data-add>' + icon('plus') + '添加日程</button></div>' +
    '<div id="day-events">' + events.map(eventRow).join('') + '</div>'
  $('day-events').scrollTop = scrollTop
}

function rangeText(period) {
  if (period.length === 1) return dateLabel(period.start)
  return dateLabel(period.start) + ' – ' + dateLabel(period.end)
}
function holidayRow(period, full) {
  const year = period.end.slice(0, 4)
  const suffix = !full && !selected.startsWith(year) ? '<small class="year-label">' + year + '年</small>' : ''
  const msg = full && period.work.length ? '<small>调休上班　' + period.work.map(dateLabel).join('、') + '</small>' : ''
  return '<button class="holiday-row" data-go="' + period.start + '">' + festivalIcon(period.name) +
    '<span><strong>' + period.name + suffix + '</strong><span>' + rangeText(period) + '</span>' + msg +
    '</span><b>休 ' + period.length + ' 天</b></button>'
}
function renderHolidays() {
  const year = selected.slice(0, 4)
  const upcoming = years[year] ? periods.filter(p => p.end >= selected).slice(0, 3) : []
  const hint = years[year] ? '该日期之后暂无已收录的假期' : year + ' 年的放假安排暂未收录'
  $('holiday-rows').innerHTML = upcoming.map(p => holidayRow(p, false)).join('') || '<p class="muted">' + hint + '</p>'
  const options = Object.keys(years)
  $('holiday-year').value = upcoming[0]?.end.slice(0, 4) || (years[year] ? year : year < options[0] ? options[0] : options.at(-1))
}
function showPeriods() {
  const y = $('holiday-year').value
  $('holiday-list').innerHTML = periods.filter(p => p.end.startsWith(y)).map(p => holidayRow(p, true)).join('')
  $('source').href = years[y].source
}

function eventGroups(events, search = false) {
  let last
  return events.map(item => {
    const title = item.date === last ? '' : '<h3>' + item.date.slice(0,4) + '年' + dateLabel(item.date) + '　' + weekday(item.date) + '</h3>'
    last = item.date
    return title + (search ? '<button class="result" data-go="' + item.date + '"><time>' + item.time + '</time><span>' + esc(item.title) + '</span>' + icon('right') + '</button>' : eventRow(item))
  }).join('')
}
function renderList() {
  const past = view === 'history'
  const now = Date.now()
  const events = state.events.filter(e => (e.start_at * 1000 <= now) === past)
  if (past) events.reverse()
  $('list-title').textContent = past ? '历史日程' : '近期日程'
  $('list-summary').textContent = (past ? '已过去的日程' : '即将到来的日程') + ' · 共 ' + events.length + ' 条'
  $('list-body').innerHTML = events.length ? eventGroups(events) : empty(past ? '还没有历史日程' : '暂时没有即将到来的日程', !past)
}

function search() {
  const query = $('query').value.trim().toLowerCase()
  const results = state.events.filter(e => [e.title, e.note, e.email, e.date].some(s => s.toLowerCase().includes(query)))
  $('results').innerHTML = results.length ? eventGroups(results, true) : '<p class="muted">' + (query ? '没有找到匹配的日程' : '暂无日程') + '</p>'
}
function openSearch() {
  $('query').value = ''
  search()
  $('find').showModal()
}

function showMonths() {
  $('months').innerHTML = Array.from({length: 12}, (_, i) => {
    const active = selected.startsWith($('year').value + '-' + pad(i + 1))
    return '<button data-month="' + (i + 1) + '" class="' + (active ? 'primary' : '') + '">' + (i + 1) + '月</button>'
  }).join('')
  $('year-prev').disabled = $('year').value === '1901'
  $('year-next').disabled = $('year').value === '2100'
}

function reminderTip() {
  const enabled = $('reminder').checked
  $('mail-fields').hidden = !enabled
  $('recipient').required = enabled
  $('recipient').disabled = !enabled
  const start = Date.parse($('date').value + 'T' + $('time').value + '+08:00')
  const delta = start - Date.now()
  const sent = editing?.sent_at && editing.start_at * 1000 === start && editing.email === $('recipient').value.trim()
  const setup = !state.mail.configured && !sent && delta > 0
  $('setup').hidden = !setup || state.mail.remote
  $('mail-tip').classList.toggle('warning', setup)
  $('mail-tip').textContent = sent ? '这条日程的提醒已发送。' :
    delta <= 0 ? '该时间已过，不会发送提醒。' :
    setup ? (state.mail.remote ? '请在运行备忘录的电脑上配置发件邮箱，之后才能发信。' : '尚未配置发件邮箱，保存后暂时无法发送提醒。') :
    delta <= DAY ? '距开始不足一天，保存后将尽快发送提醒。' :
    Number.isFinite(start) ? '计划于 ' + localISO(start - DAY).replace('T', ' ') + '（北京时间）发送。' : ''
}

function edit(item = null) {
  editing = item
  const date = item?.date || (view === 'calendar' ? selected : todayKey())
  const nextHour = Number(localISO(Date.now()).slice(11, 13)) + 1
  $('event-form').reset()
  $('edit-label').textContent = item ? '编辑日程' : '新建日程'
  $('save').textContent = item ? '保存修改' : '保存日程'
  $('remove').hidden = !item
  $('title').value = item?.title || ''
  $('date').value = date
  $('time').value = item?.time || (date !== todayKey() ? '09:00' : nextHour < 24 ? pad(nextHour) + ':00' : '23:59')
  $('note').value = item?.note || ''
  $('reminder').checked = item ? !!item.email : !!state.email
  $('recipient').value = item?.email || state.email
  $('editor').querySelector('.error').textContent = ''
  reminderTip()
  $('editor').showModal()
}

async function mutate(form, path, method, data, onDone) {
  if (form.ariaBusy === 'true') return
  const error = form.querySelector('.error')
  error.textContent = ''
  form.ariaBusy = 'true'
  form.inert = true
  const submit = form.querySelector('[type=submit]')
  const original = submit.textContent
  submit.disabled = true
  submit.textContent = data.smtp ? '正在验证…' : '处理中…'
  try {
    const next = await request(path, method, data)
    version++
    setState(next)
    form.closest('dialog').close()
    onDone()
    render()
  } catch (err) {
    error.textContent = err.message
    error.scrollIntoView({block: 'nearest'})
  } finally {
    form.inert = false
    form.ariaBusy = 'false'
    submit.textContent = original
    submit.disabled = false
  }
}

$('event-form').onsubmit = event => {
  event.preventDefault()
  const date = $('date').value
  const data = {
    title: $('title').value.trim(), start: date + 'T' + $('time').value, note: $('note').value,
    email: $('reminder').checked ? $('recipient').value.trim() : '', revision: editing?.revision
  }
  mutate(event.target, editing ? 'api/events/' + editing.id : 'api/events', editing ? 'PUT' : 'POST', data, () => {
    if (!editing || view === 'calendar') {
      selected = date
      view = 'calendar'
    } else {
      view = Date.parse(data.start + '+08:00') > Date.now() ? 'upcoming' : 'history'
    }
    toast(editing ? '日程已更新' : '日程已创建')
  })
}
$('remove').onclick = () => {
  $('delete-title').textContent = editing.title
  $('confirm').querySelector('.error').textContent = ''
  $('confirm').showModal()
}
$('delete-form').onsubmit = event => {
  event.preventDefault()
  mutate(event.target, 'api/events/' + editing.id, 'DELETE', {revision: editing.revision}, () => {
    $('editor').close()
    toast('日程已删除')
  })
}

let mailMode = 'keep'
function prefsMode(mode) {
  mailMode = mode
  const {configured, sender, external, remote} = state.mail
  const changing = mode === 'edit', removing = mode === 'remove'
  $('smtp-form').hidden = !changing
  $('smtp-form').querySelectorAll('input,select').forEach(field => {
    field.disabled = !changing
    field.required = changing
  })
  $('mail-status').textContent = removing ? '保存后将移除发件账号并暂停邮件提醒。' :
    configured ? '发件邮箱　' + sender + (external ? '（外部配置）' : '') : '尚未配置发件邮箱'
  if (remote) $('mail-status').textContent = (configured ? '发件邮箱已配置' : '尚未配置发件邮箱') + '，请在本机管理发件账号。'
  $('mail-change').hidden = external || remote
  $('mail-change').textContent = mode !== 'keep' ? (configured ? '撤销' : '暂不配置') : configured ? '更换' : '去配置'
  $('disconnect').hidden = !configured || external || remote || mode !== 'keep'
  $('prefs-save').textContent = changing ? '验证并保存' : '保存设置'
  $('preferences').querySelector('.error').textContent = ''
}
function openSettings() {
  $('prefs-form').reset()
  $('default-email').value = state.email
  if (state.mail.cloud) {
    $('logout').hidden = false
    $('port').readOnly = true
    $('smtp-help').textContent = '请在邮箱服务商处开启 SMTP。支持 SSL 465 或 STARTTLS 587。验证成功后，发件配置会加密保存在 Cloudflare D1。'
    const last = state.mail.checkedAt
    const check = last ? '上次自动检查（北京时间）' + localISO(last * 1000).replace('T',' ') : '等待首次定时检查。'
    $('runtime-note').textContent = (state.mail.clockError ? '云端任务尚未恢复，请稍后重新检查。' : '云端每分钟检查提醒，按开始前 24 小时发送。电脑关机后仍可运行。') + check
  }
  prefsMode(state.mail.configured || state.mail.remote ? 'keep' : 'edit')
  $('preferences').showModal()
}
$('preferences').onclose = () => { $('password').value = '' }
$('mail-change').onclick = () => prefsMode(mailMode === 'keep' ? 'edit' : 'keep')
$('disconnect').onclick = () => prefsMode('remove')
$('security').onchange = () => { $('port').value = $('security').value === 'ssl' ? 465 : 587 }
$('prefs-form').onsubmit = event => {
  event.preventDefault()
  const data = {email: $('default-email').value.trim()}
  if (mailMode === 'remove') data.smtp = null
  if (mailMode === 'edit') {
    data.smtp = {
      user: $('sender').value.trim(), password: $('password').value, host: $('host').value.trim(),
      port: Number($('port').value), security: $('security').value
    }
  }
  mutate(event.target, 'api/settings', 'PUT', data, () => {
    if ($('editor').open) {
      if (!$('recipient').value) $('recipient').value = state.email
      reminderTip()
    } else toast(data.smtp ? '发件邮箱验证成功，设置已保存' : '设置已保存')
  })
}

for (const field of ['date','time','reminder','recipient']) $(field).oninput = reminderTip
$('setup').onclick = $('settings').onclick = openSettings
$('retry').onclick = initialize
$('new').onclick = () => edit()
$('search').onclick = openSearch
$('query').oninput = search
$('today').onclick = () => goTo(todayKey())
$('prev').onclick = () => stepMonth(-1)
$('next').onclick = () => stepMonth(1)
$('day-prev').onclick = () => goTo(shift(selected, -1))
$('day-next').onclick = () => goTo(shift(selected, 1))
$('pick-month').onclick = () => {
  $('year').value = selected.slice(0, 4)
  showMonths()
  $('month-dialog').showModal()
}
$('year').replaceChildren(...Array.from({length: 200}, (_, i) => new Option(i + 1901 + '年', i + 1901)))
$('year').onchange = showMonths
$('year-prev').onclick = () => { $('year').selectedIndex--; showMonths() }
$('year-next').onclick = () => { $('year').selectedIndex++; showMonths() }
$('holiday-year').onchange = showPeriods
$('show-holidays').onclick = () => { showPeriods(); $('all-holidays').showModal() }
tabs.forEach(btn => btn.onclick = () => { view = btn.dataset.view; render() })

document.addEventListener('click', event => {
  const btn = event.target.closest('button')
  if (!btn || btn.disabled || btn.closest('[aria-busy="true"]')) return
  const d = btn.dataset
  if ('close' in d) btn.closest('dialog').close()
  if ('add' in d) edit()
  if (d.date) goTo(d.date)
  if (d.month) {
    $('month-dialog').close()
    toMonth(+$('year').value, +d.month)
  }
  if (d.go) {
    btn.closest('dialog')?.close()
    goTo(d.go)
    if (window.innerWidth <= 830) $('calendar').scrollIntoView({block: 'start'})
  }
  if (d.event) {
    const item = state.events.find(e => e.id === +d.event)
    if (item) edit(item)
  }
})
document.querySelectorAll('dialog').forEach(dialog => {
  dialog.oncancel = event => { if (dialog.querySelector('[aria-busy="true"]')) event.preventDefault() }
  if (!dialog.querySelector('form')) dialog.onclick = event => {
    if (event.target !== dialog) return
    const box = dialog.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close()
  }
})
document.addEventListener('keydown', event => {
  if (document.querySelector('dialog[open]') || event.ctrlKey || event.metaKey || event.altKey) return
  if (event.key === '/') { event.preventDefault(); openSearch() }
  if (!event.target.closest('#grid')) return
  const offset = {ArrowUp:-7, ArrowDown:7, ArrowRight:1, ArrowLeft:-1}[event.key]
  if (offset) {
    event.preventDefault()
    goTo(shift(selected, offset))
    $('grid').querySelector('.selected').focus()
  }
})
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })
setInterval(() => { if (!document.hidden) refresh() }, 30000)
initialize()
