// A user-need label below this confidence is flagged for review. The classifier's
// confidence clusters at 0.70 and up (0.72, 0.78, 0.82...), with only a thin
// tail below it, so this catches the genuinely unsure labels without lighting
// up most of the table. Keep in sync with LOW_CONFIDENCE in server/routes/content.js,
// which powers the "Low confidence" filter.
export const LOW_CONFIDENCE = 0.7;

export function isLowConfidence(confidence) {
  return confidence != null && confidence < LOW_CONFIDENCE;
}
