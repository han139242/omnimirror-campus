// Eligibility describes provenance, not sensor accuracy. Keep old raw rows intact.
const testSource = /(?:^|[-_\s])(test|check|fixture|synthetic|demo)(?:$|[-_\s])/i;
/* 识别普通上行、演示或验收注入的不同来源，避免混算。 */ export function evidenceOrigin(frame) {
  for (const value of [frame, frame?.state, frame?.status]) {
    if (!value || typeof value !== 'object') continue;
    if (value.simulation === true || value.synthetic === true || value.test === true)
      return { eligible: false, reason: '明确标记为模拟或测试的数据' };
    if (typeof value.source === 'string' && testSource.test(value.source))
      return { eligible: false, reason: `联调来源：${value.source}` };
  }
  return { eligible: true, reason: '未标记为测试；质量与实物动作另行核验' };
}
/* 标记设备数据是否来自真实采集，供入库台账和验收统计共同过滤。 */
export function eligibleJson(text) {
  try { return evidenceOrigin(JSON.parse(text)).eligible ? 1 : 0; }
  catch { return 0; }
}

// Missing/invalidated entries use the original classifier; no test frame becomes real.
export const UPLINK_ELIGIBILITY = 'COALESCE((SELECT eligible FROM uplink_evidence AS evidence WHERE evidence.deviceId=uplink.deviceId AND evidence.seq=uplink.seq),campus_evidence_eligible(uplink.data))';
export const REAL_UPLINK = `${UPLINK_ELIGIBILITY}=1`;
export const EXCLUDED_UPLINK = `${UPLINK_ELIGIBILITY}=0`;
