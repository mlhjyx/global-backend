// Display policy only. Raw observations retain their counts and intervals.
export const HIDDEN_SAMPLE = "样本不足（n<10，不展示）";
export const hideSample = (row) => row.denominator > 0 && row.denominator < 10;
export const sampleNote = (row) => row.denominator >= 10 && row.denominator < 30 ? "（样本不足 n<30）" : "";
