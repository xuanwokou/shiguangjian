export const DAY = 86400000
export const MIN = '1901-01-01'
export const MAX = '2100-12-31'
export const pad = n => String(n).padStart(2, '0')
export const keyOf = date => new Date(date).toISOString().slice(0, 10)
export const localISO = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 16)
export const todayKey = () => localISO(Date.now()).slice(0, 10)
export const shift = (key, days) => keyOf(Date.parse(key) + days * DAY)
export const dateLabel = key => +key.slice(5, 7) + '月' + +key.slice(8) + '日'
export const weekday = key => '星期' + '日一二三四五六'[new Date(key).getUTCDay()]
export const dateInMonth = (year, month, day) => keyOf(Date.UTC(year, month - 1, Math.min(day, new Date(Date.UTC(year, month, 0)).getUTCDate())))

const lunarFormat = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric'})
const numerals = '一二三四五六七八九十'
const solarHolidays = { '01-01': '元旦', '05-01': '劳动节', '10-01': '国庆节' }
const lunarHolidays = { 正月初一: '春节', 正月十五: '元宵节', 五月初五: '端午节', 七月初七: '七夕', 八月十五: '中秋节', 九月初九: '重阳节', 腊月初八: '腊八节' }
const lunarCache = new Map()
const animals = '鼠牛虎兔龙蛇马羊猴鸡狗猪'

function lunarDay(day) {
  return ({10: '初十', 20: '二十', 30: '三十'})[day] || '初十廿'[Math.floor(day / 10)] + numerals[(day - 1) % 10]
}

// Some Intl/ICU versions place the 2027 new moon one day late.
// Use the published month starts for all years covered by our holiday data.
export function installLunarMonths(months) {
  const firsts = Object.keys(months).sort()
  let year = +firsts[0].slice(0, 4)
  for (let i = 0; i + 1 < firsts.length; i++) {
    const start = firsts[i], month = months[start]
    if (month === '正月') year = +start.slice(0, 4)
    const n = year - 4
    const name = '甲乙丙丁戊己庚辛壬癸'[n % 10] + '子丑寅卯辰巳午未申酉戌亥'[n % 12] + animals[n % 12] + '年'
    const length = (Date.parse(firsts[i+1]) - Date.parse(start)) / DAY
    for (let j = 0; j < length; j++) {
      const day = lunarDay(j + 1)
      lunarCache.set(shift(start, j), {year:name, month, day, date:month + day})
    }
  }
}

function lunar(key) {
  if (lunarCache.has(key)) return lunarCache.get(key)
  const {yearName, relatedYear, month, day} = Object.fromEntries(lunarFormat.formatToParts(new Date(key)).map(p => [p.type, p.value]))
  if (!month || !yearName) return {year: '', month: '', day: '', date: ''}
  const m = ({一月: '正月', 十一月: '冬月', 十二月: '腊月'})[month] || month
  const animal = animals[(Number(relatedYear) - 4) % 12]
  const d = lunarDay(Number(day))
  const result = {year: yearName + animal + '年', month: m, day: d, date: m + d}
  lunarCache.set(key, result)
  return result
}

export function calendarInfo(key, terms) {
  const cn = lunar(key)
  const festival = solarHolidays[key.slice(5)] || lunarHolidays[cn.date] ||
    (cn.month === '腊月' && lunar(shift(key, 1)).date === '正月初一' ? '除夕' : '')
  const term = terms[key] || ''
  return {...cn, festival, term, label: festival || term || (cn.day === '初一' ? cn.month : cn.day)}
}

export function holidayPeriods(days) {
  const periods = []
  const sorted = Object.entries(days).sort(([a],[b]) => a.localeCompare(b))
  for (const [key, {type, name}] of sorted) {
    if (type !== 'off') continue
    const prev = periods.at(-1)
    if (prev?.name === name && shift(prev.end, 1) === key) {
      prev.end = key
      prev.length++
    } else {
      periods.push({name, start: key, end: key, length: 1, work: []})
    }
  }
  for (const [key, {type, name}] of sorted) {
    if (type !== 'work') continue
    const period = periods.find(p => p.name === name && shift(p.start, -20) <= key && shift(p.end, 20) >= key)
    period?.work.push(key)
  }
  return periods
}
