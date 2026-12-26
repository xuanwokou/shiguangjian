const paths = {
  left: '<path d="m15 6-6 6 6 6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7.5 3v4M16.5 3v4M3 10h18M8 14h.3M12 14h.3m3.7 0h.3M8 17.5h.3m3.7 0h.3"/>',
  list: '<path d="M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1"/>',
  history: '<path d="M3 4v5h5M3 9a9 9 0 1 1 .2 6M12 7.5V12l3.2 2"/>',
  settings: '<path d="M10 2h4l.6 2.4 2.1 1.2 2.4-.6 2 3.5-1.8 1.8v3.4l1.8 1.8-2 3.5-2.4-.6-2.1 1.2L14 22h-4l-.6-2.4-2.1-1.2-2.4.6-2-3.5 1.8-1.8v-3.4L2.9 8.5l2-3.5 2.4.6 2.1-1.2z"/><circle cx="12" cy="12" r="3.3"/>',
  search: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16.3 16.3 4.6 4.6"/>',
  mail: '<rect x="2" y="4.5" width="20" height="15" rx="3"/><path d="m3 6 9 7 9-7"/>',
  clock: '<circle cx="12" cy="12" r="9.3"/><path d="M12 6.5V12l3 2"/>',
  flag: '<path d="M5 21V4m0 1c6-6 8 4 15-1v10c-7 5-9-5-15 1"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/>',
  external: '<path d="M14 4h6v6m0-6-9 9M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5"/>',
  edit: '<path d="M13.5 6.5l4 4M4 20l4.5-1L20 7.5a1.4 1.4 0 0 0 0-2L18.5 4a1.4 1.4 0 0 0-2 0L5 15.5z"/>',
  sunrise: '<path d="M2 17h20M6 20h12M6 17a6 6 0 1 1 12 0M12 4v3M4 7l2 2m14-2-2 2M2 12l1 .5M22 12l-1 .5"/>',
  lantern: '<path d="M12 1v2M9 4h6M9 17h6M12 17v5m-2-3v2m4-2v2"/><rect x="3" y="5.5" width="18" height="10" rx="5"/><ellipse cx="12" cy="10.5" rx="4" ry="5"/>',
  sprout: '<path d="M12 21v-5C12 10 7 9 2.5 9C3 14 5.5 17 12 16Zm0 0c0-3 0-4 2-6M12.5 11.7C12 6 16 3 21.5 3.5c-.4 6-4.3 8.5-9 8.2ZM6 21h12"/>',
  bag: '<rect x="2.5" y="7" width="19" height="14" rx="2"/><path d="M8 7V4h8v3M3 12q9 4 18 0m-9 0v3"/>',
  moon: '<path d="M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11Zm-4-11v6m-3-3h6"/>',
  boat: '<path d="M3 14h18l-5 5H8Zm2 7h14M12 14V3l7 8h-7M9 6l-5 5h5z"/>',
}

export function icon(name) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths[name] + '</svg>'
}
export function festivalIcon(name) {
  const key = ({ 元旦: 'sunrise', 春节: 'lantern', 清明节: 'sprout', 劳动节: 'bag', 中秋节: 'moon', 端午节: 'boat' })[name] || 'flag'
  return '<span class="festival-icon ' + key + '">' + icon(key) + '</span>'
}
