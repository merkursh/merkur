/**
 * An amount as Paddle counts it, in the currency's smallest unit, written out
 * for `locale`: `1000` EUR is `€10.00`, and `1000` JPY, which has no smaller
 * unit, is `¥1,000`.
 */
export function moneyText(amount: number, currency: string, locale: string): string {
  const format = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    currencyDisplay: 'narrowSymbol',
  });
  return format.format(amount / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 0));
}
