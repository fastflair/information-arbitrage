/** Sector tags from SEC SIC codes, and which sectors each congressional committee oversees. */

export type Sector = 'defense' | 'tech' | 'energy' | 'healthcare' | 'financials' | 'agriculture' | 'transport' | 'telecom' | 'industrials' | 'consumer' | 'materials' | 'realestate';

const SIC_RANGES: Array<[number, number, Sector]> = [
  [3480, 3489, 'defense'], [3720, 3729, 'defense'], [3760, 3769, 'defense'], [3795, 3795, 'defense'], [3812, 3812, 'defense'],
  [3570, 3579, 'tech'], [3670, 3679, 'tech'], [3825, 3829, 'tech'], [7370, 7379, 'tech'], [3660, 3669, 'telecom'], [4800, 4899, 'telecom'],
  [1200, 1399, 'energy'], [2900, 2999, 'energy'], [4900, 4999, 'energy'], [4610, 4619, 'energy'],
  [2830, 2836, 'healthcare'], [3840, 3851, 'healthcare'], [8000, 8099, 'healthcare'], [5120, 5122, 'healthcare'], [8731, 8731, 'healthcare'],
  [6000, 6499, 'financials'], [6700, 6799, 'financials'], [6500, 6599, 'realestate'], [6798, 6798, 'realestate'],
  [100, 999, 'agriculture'], [2000, 2099, 'agriculture'], [2870, 2879, 'agriculture'],
  [4000, 4599, 'transport'], [3710, 3716, 'transport'], [3740, 3743, 'transport'],
  [1000, 1099, 'materials'], [1400, 1499, 'materials'], [2800, 2829, 'materials'], [3300, 3399, 'materials'],
  [1500, 1799, 'industrials'], [3400, 3569, 'industrials'], [3580, 3669, 'industrials'], [3800, 3899, 'industrials'],
  [5000, 5999, 'consumer'], [7000, 7369, 'consumer'], [7800, 7999, 'consumer'], [2100, 2399, 'consumer'],
];

/** First matching range wins, so specific ranges (defense, tech) are listed before broad ones. */
export function sectorForSic(sic: number | string | null | undefined): Sector | null {
  const n = Number(sic);
  if (!Number.isFinite(n) || n <= 0) return null;
  for (const [lo, hi, s] of SIC_RANGES) if (n >= lo && n <= hi) return s;
  return null;
}

/** Committee thomas_id prefix (full committee, 4 chars) → sectors it legislates/oversees. */
export const COMMITTEE_SECTORS: Record<string, Sector[]> = {
  HSAS: ['defense'], SSAS: ['defense'],                       // Armed Services
  HLIG: ['defense', 'tech'], SLIN: ['defense', 'tech'],       // Intelligence
  HSHM: ['defense', 'tech'], SSGA: ['defense', 'tech'],       // Homeland Security
  HSFA: ['defense'], SSFR: ['defense'],                       // Foreign Affairs / Relations
  HSIF: ['energy', 'healthcare', 'tech', 'telecom'],          // Energy & Commerce
  SSEG: ['energy'], HSII: ['energy', 'materials'],            // Energy & Nat. Resources / Natural Resources
  SSEV: ['energy', 'industrials'],                            // Environment & Public Works
  HSBA: ['financials', 'realestate'], SSBK: ['financials', 'realestate'], // Financial Services / Banking
  HSSY: ['tech', 'defense'],                                  // Science, Space & Technology
  SSCM: ['tech', 'telecom', 'transport'],                     // Commerce, Science & Transportation
  HSAG: ['agriculture'], SSAF: ['agriculture'],               // Agriculture
  HSPW: ['transport', 'industrials'],                         // Transportation & Infrastructure
  SSHR: ['healthcare'],                                       // HELP
  HSWM: ['healthcare', 'financials'], SSFI: ['healthcare', 'financials'], // Ways & Means / Finance
  HSJU: ['tech'], SSJU: ['tech'],                             // Judiciary (antitrust)
  HSAP: ['defense'], SSAP: ['defense'],                       // Appropriations (defense subcommittees dominate)
  HSVR: ['healthcare'], SSVA: ['healthcare'],                 // Veterans' Affairs
};

export function committeeSectors(committeeIds: string[]): Sector[] {
  return [...new Set(committeeIds.flatMap((id) => COMMITTEE_SECTORS[id.slice(0, 4)] ?? []))];
}
