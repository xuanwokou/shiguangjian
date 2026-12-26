import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {DAY, localISO, shift, dateInMonth, calendarInfo, holidayPeriods, installLunarMonths} from '../public/dates.js'

const read = name => JSON.parse(readFileSync(new URL('../public/' + name + '.json', import.meta.url), 'utf8'))
const {months} = read('lunar')
const {years} = read('holidays')
const terms = read('terms').days
const holidays = Object.assign({}, ...Object.values(years).map(y => y.days))
const info = date => calendarInfo(date, terms)
installLunarMonths(months)

test('北京时间跨日以及月底的前后月切换', () => {
  assert.equal(localISO(Date.parse('2026-12-31T16:05:00Z')), '2027-01-01T00:05')
  assert.equal(dateInMonth(2026, 13, 31), '2027-01-31')
  assert.equal(dateInMonth(2024, 2, 31), '2024-02-29')
  assert.equal(dateInMonth(2025, 2, 29), '2025-02-28')
  assert.equal(dateInMonth(2024, 0, 31), '2023-12-31')
})
test('每个农历月有 29 或 30 天，春节与除夕相连', () => {
  const starts = Object.keys(months).sort()
  for (let i=1; i<starts.length; i++) {
    const key = starts[i]
    const length = (Date.parse(key) - Date.parse(starts[i-1])) / DAY
    assert.ok(length === 29 || length === 30)
    if (months[key] !== '正月' || key > '2027-12-31') continue
    assert.equal(info(key).festival, '春节')
    assert.equal(info(shift(key, -1)).festival, '除夕')
    assert.equal(holidays[key].type, 'off')
  }
  assert.equal(info('2027-02-05').date, '腊月廿九')
  assert.equal(info('2027-02-06').date, '正月初一')
  assert.equal(info('2027-02-06').year, '丁未羊年')
  assert.equal(info('2026-09-25').festival, '中秋节')
  assert.equal(info('2025-07-25').date, '闰六月初一')
})
test('节气每月两个，冬至显示在正确日期', () => {
  for (const year in years) {
    for (let month=1; month<=12; month++) {
      const prefix = dateInMonth(+year,month,1).slice(0,7)
      assert.equal(Object.keys(terms).filter(k => k.startsWith(prefix)).length, 2)
    }
  }
  assert.equal(info('2026-12-22').label, '冬至')
})
test('放假、补班全部匹配，跨年连休只显示一次', () => {
  const periods = holidayPeriods(holidays)
  const days = Object.values(holidays)
  assert.equal(periods.reduce((n,p) => n + p.length,0), days.filter(d => d.type === 'off').length)
  assert.equal(periods.flatMap(p => p.work).length, days.filter(d => d.type === 'work').length)
  assert.equal(periods.find(p => p.end === '2019-01-01').length, 3)
  assert.deepEqual(periods.find(p => p.start === '2027-02-05').work, ['2027-01-31','2027-02-14'])
})
