// Input is a provider error, never assistant output. Return only a stable public reason.
export function modelLimitReason(error) {
  const fields = [];
  function collect(value, depth) {
    if (value == null || depth > 4 || fields.length >= 32) return;
    if (typeof value === 'string' || typeof value === 'number') {
      fields.push(String(value).slice(0, 4096));
    } else if (typeof value === 'object') {
      for (const key of ['code', 'type', 'codexErrorInfo', 'status', 'statusCode', 'httpStatusCode',
        'message', 'details', 'additionalDetails', 'error', 'data', 'httpConnectionFailed', 'responseStreamConnectionFailed']) {
        collect(value[key], depth + 1);
      }
    }
  }
  collect(error, 0);
  const quota = 'provider_quota_exhausted';
  const rate = 'provider_rate_limited';
  const tags = fields.map(value => value.replace(/[_ -]/g, '').toLowerCase());
  if (tags.some(tag => ['usagelimitexceeded', 'insufficientquota', 'insufficientbalance', 'billinghardlimitreached',
    'quotaexceeded', 'quotaexhausted', 'insufficientcredits', '402'].includes(tag))) return quota;
  if (tags.some(tag => ['ratelimitexceeded', 'ratelimiterror', 'ratelimited', 'toomanyrequests'].includes(tag))) return rate;
  const detail = fields.join('\n');
  if (/\b(?:requests?|tokens?) per (?:minute|second)\b|\btoo many (?:concurrent )?requests\b|请求(?:速率|并发)[^\n。]{0,12}(?:上限|超限)/i.test(detail)) return rate;
  if (/\binsufficient[ _-]+(?:quota|credits?|balance)\b|\b(?:quota|credits?|balance|usage[ _-]+limit)[ _-]+(?:exceeded|exhausted|reached|depleted)\b|\b(?:hit|reached|exceeded) (?:your |the )?(?:current )?(?:usage limit|quota)\b|\bout of (?:credits?|balance)\b|余额不足|(?:配额|额度)[^\n。]{0,8}(?:用尽|耗尽|不足|已达上限)/i.test(detail)) return quota;
  if (tags.includes('429') || /\brate[ _-]+limit(?:ed|ing|[ _-]+(?:exceeded|reached|hit|error))\b|\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?)\s*[:=]?\s*429\b|请求(?:过于|太)频繁/i.test(detail)) return rate;
  if (/\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?)\s*[:=]?\s*402\b/i.test(detail)) return quota;
  return null;
}
