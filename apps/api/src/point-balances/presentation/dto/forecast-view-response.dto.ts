/** Shape only, from the FEAT-06 dev pack's `ForecastDay`/`ForecastView` schemas. */
export class ForecastDayDto {
  expiresOn: string;
  amount: string;
}

export class ForecastViewResponseDto {
  pointTypeId: string;
  asOf: string;
  horizonDays: number;
  totalExpiring: string;
  days: ForecastDayDto[];
}
