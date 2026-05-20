(function attachCityMatchHelper(globalScope) {
  const CITY_ALIASES = {
    京: '北京',
    沪: '上海',
    津: '天津',
    渝: '重庆',
    穗: '广州',
    羊城: '广州',
    鹏城: '深圳',
    蓉: '成都',
    蓉城: '成都',
    杭: '杭州',
    苏: '苏州'
  };

  function normalizeCityText(value) {
    return String(value || '')
      .trim()
      .replace(/\s+/g, '')
      .replace(/[，,。.;；]+$/g, '')
      .toLowerCase();
  }

  function normalizeCityName(value) {
    const normalized = normalizeCityText(value);
    if (normalized.length > 1 && normalized.endsWith('市')) {
      return normalized.slice(0, -1);
    }
    return normalized;
  }

  function flattenCities(source) {
    const groups = Array.isArray(source)
      ? source
      : (globalScope && Array.isArray(globalScope.CHINA_PROVINCES) ? globalScope.CHINA_PROVINCES : []);
    const seen = new Set();
    const cities = [];

    for (const group of groups) {
      if (group && Array.isArray(group.cities)) {
        for (const entry of group.cities) {
          const city = typeof entry === 'string' ? entry : entry && entry.city;
          if (!city || seen.has(city)) continue;
          seen.add(city);
          cities.push(city);
        }
      } else if (group && group.city) {
        const city = group.city;
        if (!seen.has(city)) {
          seen.add(city);
          cities.push(city);
        }
      }
    }

    return cities;
  }

  function result(status, city, matches) {
    return { status, city: city || '', matches: matches || [] };
  }

  function byPriority(cities, predicate) {
    return cities.filter((city) => predicate(city, normalizeCityName(city)));
  }

  function resolveCanonicalCityInput(rawValue, citySource) {
    const raw = normalizeCityText(rawValue);
    const query = normalizeCityName(rawValue);
    if (!query) return result('empty', '', []);

    const cities = flattenCities(citySource);
    const aliasTarget = CITY_ALIASES[raw] || CITY_ALIASES[query];
    if (aliasTarget && cities.includes(aliasTarget)) {
      return result('unique', aliasTarget, [aliasTarget]);
    }

    const exact = byPriority(cities, (city, normalized) => normalized === query || normalizeCityText(city) === raw);
    if (exact.length === 1) return result('unique', exact[0], exact);
    if (exact.length > 1) return result('ambiguous', '', exact.slice(0, 12));

    const prefix = byPriority(cities, (_city, normalized) => normalized.startsWith(query));
    if (prefix.length === 1) return result('unique', prefix[0], prefix);
    if (prefix.length > 1) return result('ambiguous', '', prefix.slice(0, 12));

    const contains = byPriority(cities, (_city, normalized) => normalized.includes(query));
    if (contains.length === 1) return result('unique', contains[0], contains);
    if (contains.length > 1) return result('ambiguous', '', contains.slice(0, 12));

    return result('none', '', []);
  }

  function getCityInputHint(rawValue, citySource) {
    const match = resolveCanonicalCityInput(rawValue, citySource);
    if (match.status === 'empty') return '输入城市名，按 Enter 添加（必须匹配城市库）';
    if (match.status === 'unique') return `按 Enter 添加：${match.city}`;
    if (match.status === 'ambiguous') return `匹配到多个城市：${match.matches.slice(0, 6).join(' / ')}，请继续输入`;
    return '未匹配城市库，请输入城市名';
  }

  function shouldCommitCityInputKey(event) {
    return !!event
      && event.key === 'Enter'
      && event.isComposing !== true
      && event.keyCode !== 229;
  }

  const api = {
    resolveCanonicalCityInput,
    getCityInputHint,
    shouldCommitCityInputKey,
    normalizeCityName,
    flattenCities
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (globalScope) {
    globalScope.CityMatchHelper = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
