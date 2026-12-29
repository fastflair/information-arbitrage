# Walk-forward 2026: rules used each quarter

Rules chosen on all data before the quarter (highest total return, 20+ buys), then traded unchanged through it. Buys need every buy rule; the first sell rule to fire sells. Decided at the close, traded at the next open, 20 slots, 0.1% cost per side.

SPY over the same period: +8.3%. History starts 2025-01-02; 2025 is almost entirely House trades, because stored Form 4 filings start in December 2025.

`trades.csv` lists every trade with the quarter whose rules bought it, the quarter whose rules sold it, and the sell rule that fired. A stock bought in one quarter is sold by the rules of the quarter in force at the time.

## up to 3 rules (main test): -4.0%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2026 | Volume rate of change bullish<br>Opening gap 2%+ (3 days) bullish | SMA 9/21 crossed in last 3 days bearish<br>Relative strength vs SPY (50-day) bearish<br>Technical rating (10 votes) bearish | 30 days | +78.6% | -7.4% | -4.6% |
| Q2-2026 | Ease of movement bullish<br>Opening gap 2%+ (3 days) bullish<br>Relative strength vs SPY (50-day) bullish | SMA 50/100 crossed in last 3 days bearish<br>Keltner breakout bearish<br>Stop-loss 8% | 10 days | +94.7% | +15.2% | +14.8% |
| Q3-2026 | Positive volume index bullish<br>Market facilitation index green / squat bullish<br>25%+ below ~52-week high | EMA 20/50 crossed in last 3 days bearish | 15 days | +290.5% | -5.7% | +2.1% |
| Q4-2026 | Volatility stop bullish<br>25%+ below ~52-week high | SMA 50/200 crossed in last 3 days bearish<br>Volatility ≤ 40% / > 100% bearish<br>Not up after 15 days | 10 days | +206.4% | -4.6% | -3.2% |

## 1 rule: +0.5%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2026 | Opening gap 2%+ (3 days) bullish | SMA 5/20 crossed in last 3 days bearish | 30 days | +61.7% | -2.4% | -4.6% |
| Q2-2026 | Below 5% envelope | SMA 12/26 crossed in last 3 days bearish | 10 days | +63.8% | +19.8% | +14.8% |
| Q3-2026 | Opening gap 2%+ (3 days) bullish | EMA 10 vs 50 bearish | 15 days | +169.1% | -10.1% | +2.1% |
| Q4-2026 | Below 5% envelope | EMA 20/50 crossed in last 3 days bearish | 10 days | +118.4% | -4.4% | -3.2% |

## 2 rules: -3.8%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2026 | Volume rate of change bullish<br>Opening gap 2%+ (3 days) bullish | SMA 9/21 crossed in last 3 days bearish<br>Relative strength vs SPY (50-day) bearish | 30 days | +75.8% | -7.7% | -4.6% |
| Q2-2026 | Elder force index bullish<br>25%+ below ~52-week high | SMA 50/200 crossed in last 3 days bearish<br>Not up after 30 days | 10 days | +86.8% | +23.2% | +14.8% |
| Q3-2026 | Opening gap 2%+ (3 days) bullish<br>SPY above / below SMA50 bullish | EMA 20/50 crossed in last 3 days bearish<br>Within 10% of / 40%+ below ~52-week high bearish | 15 days | +232.5% | -11.0% | +2.1% |
| Q4-2026 | Volume rate of change bullish<br>25%+ below ~52-week high | Volatility ≤ 40% / > 100% bearish<br>Not up after 15 days | 10 days | +189.9% | -4.9% | -3.2% |

## 3 rules: +0.6%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2026 | Negative volume index bullish<br>Volume rate of change bullish<br>Opening gap 2%+ (3 days) bullish | Mass index bulge bearish<br>Negative volume index bearish<br>Not up after 30 days | 30 days | +74.2% | -5.8% | -4.6% |
| Q2-2026 | Ease of movement bullish<br>Opening gap 2%+ (3 days) bullish<br>Relative strength vs SPY (50-day) bullish | SMA 50/100 crossed in last 3 days bearish<br>Keltner breakout bearish<br>Stop-loss 8% | 10 days | +94.7% | +33.4% | +14.8% |
| Q3-2026 | Accelerator oscillator bullish<br>Volume rate of change bullish<br>25%+ below ~52-week high | SMA 50/200 crossed in last 3 days bearish<br>Stop-loss 25%<br>Not up after 15 days | 15 days | +242.2% | -3.8% | +2.1% |
| Q4-2026 | Price vs KAMA bullish<br>QQE bullish<br>25%+ below ~52-week high | Stop-loss 25%<br>Trailing stop 25%<br>Not up after 15 days | 10 days | +206.1% | -16.8% | -3.2% |

## up to 3 rules, picked by Sharpe: +4.1%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2026 | SuperTrend(10,3) bullish<br>Opening gap 2%+ (3 days) bullish<br>Technical rating (10 votes) bullish | SMA 50/100 crossed in last 3 days bearish<br>Mass index bulge bearish<br>Negative volume index bearish | 30 days | +65.5% | -8.0% | -4.6% |
| Q2-2026 | Fisher transform cross bullish<br>Opening gap 2%+ (3 days) bullish<br>25%+ below ~52-week high | Keltner breakout bearish<br>Within 10% of / 40%+ below ~52-week high bearish | 10 days | +86.6% | +26.3% | +14.8% |
| Q3-2026 | Chande momentum bullish<br>Opening gap 2%+ (3 days) bullish<br>Relative strength vs SPY (50-day) bullish | EMA 20/50 crossed in last 3 days bearish<br>Volatility ≤ 40% / > 100% bearish<br>Fibonacci golden zone / lost 78.6% bearish | 15 days | +217.3% | -12.0% | +2.1% |
| Q4-2026 | Accelerator oscillator bullish<br>Volatility ≤ 80%<br>25%+ below ~52-week high | SMA 50/200 crossed in last 3 days bearish<br>Volatility ≤ 40% / > 100% bearish<br>Not up after 15 days | 10 days | +195.9% | +1.9% | -3.2% |
