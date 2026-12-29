# Walk-forward 2020 to 2026: rules used each quarter

Rules chosen on all data before the quarter (highest total return, 20+ buys), then traded unchanged through it. Buys need every buy rule; the first sell rule to fire sells. Decided at the close, traded at the next open, 20 slots, 0.1% cost per side. Insider purchases (Form 4) only; companies later delisted are included.

Same period: SPY +153.2%, small caps (IWM) +75.8%. Rules learn from 2018-01-02 onward.

`trades.csv` lists every trade with the quarter whose rules bought it, the quarter whose rules sold it, and the sell rule that fired. A stock bought in one quarter is sold by the rules of the quarter in force at the time. Prices are adjusted for splits and dividends, so old prices differ from those quoted then.

| Version | Total | SPY |
|---|---|---|
| up to 3 rules (main test) | +121.7% | +153.2% |
| 1 rule | +25.0% | +153.2% |
| 2 rules | +60.3% | +153.2% |
| 3 rules | +25.2% | +153.2% |
| up to 3 rules, chosen on the last 2 years only | +33.8% | +153.2% |

## up to 3 rules (main test): +121.7%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2020 | Relative vigor index bullish<br>Forecast oscillator bullish<br>NR7 narrowest range in 7 days | EMA 50/100 crossed in last 3 days bearish<br>Positive volume index bearish | 20 days | +235.5% | -15.7% | -19.6% |
| Q2-2020 | Relative momentum index oversold (<30)<br>Volume imbalance gap (3 days) bullish<br>Up day / down day bullish | EMA 50/200 crossed in last 3 days bearish | 10 days | +223.9% | +22.7% | +20.6% |
| Q3-2020 | SMA 20 vs 50 bullish<br>Ease of movement bullish<br>Opening gap 2%+ (3 days) bullish | EMA 50/200 crossed in last 3 days bearish<br>Not up after 30 days | 20 days | +315.6% | +10.5% | +8.7% |
| Q4-2020 | Price vs LSMA20 bullish<br>Stochastic RSI oversold (<20)<br>Opening gap 2%+ (3 days) bullish | EMA 50/200 crossed in last 3 days bearish<br>Stop-loss 8%<br>Not up after 15 days | 45 days | +381.6% | +24.7% | +12.4% |
| Q1-2021 | NR7 narrowest range in 7 days<br>Opening gap 2%+ (3 days) bullish | EMA 20/200 crossed in last 3 days bearish<br>Not up after 30 days | 60 days | +573.6% | +18.6% | +6.2% |
| Q2-2021 | Stochastic RSI oversold (<20)<br>Volume rate of change bullish<br>Opening gap 2%+ (3 days) bullish | EMA 20/200 crossed in last 3 days bearish<br>Stop-loss 8%<br>Not up after 30 days | 45 days | +698.0% | +7.9% | +8.4% |
| Q3-2021 | Relative vigor index bullish<br>NR7 narrowest range in 7 days<br>Opening gap 2%+ (3 days) bullish | SMA 20/200 crossed in last 3 days bearish<br>Positive volume index bearish | 45 days | +794.0% | -0.3% | +0.6% |
| Q4-2021 | SMA 20 vs 50 bullish<br>RSI(14) < 45 pullback<br>Fisher transform oversold (<-1.5) | EMA 20/100 crossed in last 3 days bearish | 20 days | +737.6% | -4.0% | +11.1% |
| Q1-2022 | Fisher transform oversold (<-1.5)<br>Klinger oscillator bullish<br>Volume imbalance gap (3 days) bullish | SMA 20/200 crossed in last 3 days bearish | 10 days | +652.6% | -15.0% | -4.6% |
| Q2-2022 | Stochastic %K vs %D bullish<br>Coppock turning up below 0<br>Forecast oscillator bullish | SMA 50/200 crossed in last 3 days bearish | 5 days | +567.2% | -21.5% | -16.1% |
| Q3-2022 | Stochastic %K vs %D bullish<br>Coppock turning up below 0 | SMA 50/200 crossed in last 3 days bearish | 5 days | +436.6% | +3.3% | -4.9% |
| Q4-2022 | Stochastic %K vs %D bullish<br>Coppock turning up below 0 | SMA 50/200 crossed in last 3 days bearish | 5 days | +423.0% | +4.3% | +7.6% |
| Q1-2023 | Stochastic %K vs %D bullish<br>Coppock turning up below 0 | SMA 50/200 crossed in last 3 days bearish | 5 days | +456.6% | +4.4% | +7.5% |
| Q2-2023 | Stochastic %K vs %D bullish<br>Coppock turning up below 0 | SMA 50/200 crossed in last 3 days bearish | 5 days | +468.4% | +9.2% | +8.7% |
| Q3-2023 | Forecast oscillator bullish<br>WaveTrend cross bullish<br>Discount / premium zone bullish | SMA 50/200 crossed in last 3 days bearish | 5 days | +532.2% | -7.8% | -3.2% |
| Q4-2023 | Coppock turning up below 0<br>Qstick bullish<br>Discount / premium zone bullish | EMA 50/200 crossed in last 3 days bearish | 5 days | +541.3% | +18.5% | +11.6% |
| Q1-2024 | Price vs LSMA20 bullish<br>RSI(14) < 45 pullback<br>Coppock turning up below 0 | EMA 50/200 crossed in last 3 days bearish | 5 days | +585.4% | +9.1% | +10.4% |
| Q2-2024 | Price above the insider's trade-day price | 12-1 month momentum bearish<br>Stop-loss 25% | 5 days | +674.5% | -7.5% | +4.4% |
| Q3-2024 | Bull/bear power bullish | 12-1 month momentum bearish<br>Stop-loss 15%<br>Not up after 30 days | 5 days | +681.3% | +9.7% | +5.8% |
| Q4-2024 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish<br>Opening gap 2%+ (3 days) bullish | SMA 50/200 crossed in last 3 days bearish | 5 days | +880.3% | +8.9% | +2.5% |
| Q1-2025 | SMA 20 vs 50 bullish<br>Opening gap 2%+ (3 days) bullish | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish | 5 days | +843.6% | -9.6% | -4.3% |
| Q2-2025 | SMA 20 vs 50 bullish<br>NR7 narrowest range in 7 days | EMA 20/100 crossed in last 3 days bearish | 5 days | +759.0% | +0.2% | +10.8% |
| Q3-2025 | Not only new insiders<br>Schaff trend cycle oversold (<25)<br>Negative volume index bullish | EMA 50/200 crossed in last 3 days bearish | 5 days | +929.1% | +21.9% | +8.1% |
| Q4-2025 | SMA 20 vs 50 bullish<br>Bull/bear power bullish<br>Volume imbalance gap (3 days) bullish | SMA 50 vs 200 bearish<br>Keltner breakout bearish | 5 days | +935.6% | +1.3% | +2.7% |
| Q1-2026 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish | SMA 20 vs 200 bearish<br>Keltner breakout bearish | 5 days | +1044.5% | +9.5% | -4.4% |
| Q2-2026 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +1154.2% | +17.4% | +15.1% |
| Q3-2026 | Price vs HMA20 bullish<br>Stochastic %K vs %D bullish<br>Coppock turning up below 0 | SMA 50/200 crossed in last 3 days bearish | 5 days | +1338.0% | -14.8% | +2.4% |
| Q4-2026 | SPY above / below SMA50 bullish | Price vs SMA200 bearish<br>SMA 50 vs 200 bearish<br>Stop-loss 15% | 5 days | +1025.3% | -4.2% | -2.8% |

## 1 rule: +25.0%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2020 | EMA 5/20 crossed in last 3 days bullish | EMA 20/100 crossed in last 3 days bearish | 20 days | +206.5% | -35.7% | -19.6% |
| Q2-2020 | SMA 5/10 crossed in last 3 days bullish | Equal lows / highs held bearish | 10 days | +156.4% | +35.2% | +20.6% |
| Q3-2020 | Opening gap 2%+ (3 days) bullish | Not up after 30 days | 20 days | +276.3% | +3.3% | +8.7% |
| Q4-2020 | Schaff trend cycle oversold (<25) | Not up after 30 days | 45 days | +237.4% | +24.2% | +12.4% |
| Q1-2021 | Schaff trend cycle oversold (<25) | 12-1 month momentum bearish | 60 days | +303.0% | +15.1% | +6.2% |
| Q2-2021 | Opening gap 2%+ (3 days) bullish | SMA 8/20 crossed in last 3 days bearish | 45 days | +379.1% | +0.5% | +8.4% |
| Q3-2021 | SMA 10/20 crossed in last 3 days bullish | Positive volume index bearish | 45 days | +484.6% | -8.6% | +0.6% |
| Q4-2021 | SMA 12/26 crossed in last 3 days bullish | Not up after 30 days | 20 days | +466.9% | +0.0% | +11.1% |
| Q1-2022 | Opening gap 2%+ (3 days) bullish | Not up after 15 days | 10 days | +575.8% | -15.1% | -4.6% |
| Q2-2022 | Relative momentum index oversold (<30) | EMA 20/200 crossed in last 3 days bearish | 5 days | +539.4% | -12.5% | -16.1% |
| Q3-2022 | Relative momentum index oversold (<30) | EMA 20/200 crossed in last 3 days bearish | 5 days | +385.2% | -7.8% | -4.9% |
| Q4-2022 | Relative momentum index oversold (<30) | EMA 20/200 crossed in last 3 days bearish | 5 days | +381.7% | +13.4% | +7.6% |
| Q1-2023 | Relative momentum index oversold (<30) | EMA 20/200 crossed in last 3 days bearish | 5 days | +396.7% | +2.0% | +7.5% |
| Q2-2023 | Relative momentum index oversold (<30) | EMA 20/200 crossed in last 3 days bearish | 5 days | +403.8% | -2.0% | +8.7% |
| Q3-2023 | Relative momentum index oversold (<30) | EMA 20/200 crossed in last 3 days bearish | 5 days | +420.1% | -8.2% | -3.2% |
| Q4-2023 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +402.6% | +17.3% | +11.6% |
| Q1-2024 | Fisher transform oversold (<-1.5) | EMA 20/200 crossed in last 3 days bearish | 5 days | +473.5% | +0.8% | +10.4% |
| Q2-2024 | SMA4H/SMA4L gate bullish | 12-1 month momentum bearish | 5 days | +632.1% | -11.0% | +4.4% |
| Q3-2024 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +567.7% | +6.1% | +5.8% |
| Q4-2024 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +606.8% | +22.0% | +2.5% |
| Q1-2025 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +717.8% | -15.7% | -4.3% |
| Q2-2025 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +643.5% | +30.1% | +10.8% |
| Q3-2025 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +781.9% | +9.8% | +8.1% |
| Q4-2025 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +906.8% | -2.6% | +2.7% |
| Q1-2026 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +1061.7% | +14.7% | -4.4% |
| Q2-2026 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +1154.2% | +24.4% | +15.1% |
| Q3-2026 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +1430.4% | -29.0% | +2.4% |
| Q4-2026 | Not only new insiders | SMA 50 vs 200 bearish | 5 days | +1130.6% | -8.2% | -2.8% |

## 2 rules: +60.3%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2020 | Forecast oscillator bullish<br>NR7 narrowest range in 7 days | EMA 20/200 crossed in last 3 days bearish<br>Positive volume index bearish | 20 days | +229.2% | -24.6% | -19.6% |
| Q2-2020 | Coppock turning up below 0<br>Relative strength vs SPY (50-day) bullish | SMA 9/21 crossed in last 3 days bearish<br>SPY above / below SMA200 bearish | 10 days | +157.0% | -2.3% | +20.6% |
| Q3-2020 | Swing index (accumulated 14) bullish<br>Opening gap 2%+ (3 days) bullish | EMA 50/200 crossed in last 3 days bearish<br>Not up after 30 days | 20 days | +298.9% | -2.7% | +8.7% |
| Q4-2020 | Schaff trend cycle oversold (<25)<br>2 up / 2 down days bullish | EMA 50/200 crossed in last 3 days bearish<br>Stop-loss 8% | 45 days | +316.0% | +28.5% | +12.4% |
| Q1-2021 | NR7 narrowest range in 7 days<br>Opening gap 2%+ (3 days) bullish | EMA 20/200 crossed in last 3 days bearish<br>Not up after 30 days | 60 days | +573.6% | +11.3% | +6.2% |
| Q2-2021 | Positive volume index bullish<br>Opening gap 2%+ (3 days) bullish | SMA 8/20 crossed in last 3 days bearish<br>Equal lows / highs held bearish | 45 days | +528.2% | +5.6% | +8.4% |
| Q3-2021 | Coppock turning up below 0<br>Relative strength vs SPY (50-day) bullish | SMA 20/200 crossed in last 3 days bearish<br>Positive volume index bearish | 45 days | +579.6% | -10.4% | +0.6% |
| Q4-2021 | Coppock turning up below 0<br>Relative strength vs SPY (50-day) bullish | SMA 50/200 crossed in last 3 days bearish<br>Positive volume index bearish | 20 days | +565.1% | -2.7% | +11.1% |
| Q1-2022 | Price vs LSMA20 bullish<br>Ease of movement bullish | Price vs SMA200 bearish<br>EMA 50/100 crossed in last 3 days bearish | 10 days | +541.3% | -4.0% | -4.6% |
| Q2-2022 | Coppock turning up below 0<br>Discount / premium zone bullish | EMA 50/200 crossed in last 3 days bearish<br>Stop-loss 25% | 5 days | +516.0% | -23.5% | -16.1% |
| Q3-2022 | Schaff trend cycle oversold (<25)<br>SPY above / below SMA50 bullish | Price vs SMA200 bearish<br>Stop-loss 25% | 5 days | +391.4% | -5.9% | -4.9% |
| Q4-2022 | Schaff trend cycle oversold (<25)<br>SPY above / below SMA50 bullish | Price vs SMA200 bearish<br>Stop-loss 25% | 5 days | +362.1% | +13.5% | +7.6% |
| Q1-2023 | Not only new insiders<br>Schaff trend cycle oversold (<25) | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish | 5 days | +416.9% | +3.9% | +7.5% |
| Q2-2023 | Not only new insiders<br>Schaff trend cycle oversold (<25) | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish | 5 days | +465.3% | -3.8% | +8.7% |
| Q3-2023 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish | SMA 20 vs 200 bearish<br>Keltner breakout bearish | 5 days | +449.2% | +2.2% | -3.2% |
| Q4-2023 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish | SMA 20 vs 200 bearish<br>Keltner breakout bearish | 5 days | +422.3% | +14.9% | +11.6% |
| Q1-2024 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish | SMA 20 vs 200 bearish<br>Keltner breakout bearish | 5 days | +479.5% | +14.2% | +10.4% |
| Q2-2024 | Forecast oscillator bullish<br>Opening gap 2%+ (3 days) bullish | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish | 5 days | +675.4% | +10.5% | +4.4% |
| Q3-2024 | SMA 20 vs 50 bullish<br>Opening gap 2%+ (3 days) bullish | 12-1 month momentum bearish<br>Stop-loss 15% | 5 days | +611.2% | +17.9% | +5.8% |
| Q4-2024 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish | SMA 20 vs 200 bearish<br>Keltner breakout bearish | 5 days | +668.8% | +5.8% | +2.5% |
| Q1-2025 | SMA 20 vs 50 bullish<br>Opening gap 2%+ (3 days) bullish | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish | 5 days | +843.6% | -16.5% | -4.3% |
| Q2-2025 | SMA 20 vs 50 bullish<br>Bull/bear power bullish | Price vs SMA200 bearish<br>SMA 50/200 crossed in last 3 days bearish | 5 days | +641.9% | +13.2% | +10.8% |
| Q3-2025 | SMA 20 vs 50 bullish<br>Volume imbalance gap (3 days) bullish | SMA 50 vs 200 bearish<br>Keltner breakout bearish | 5 days | +705.4% | +18.5% | +8.1% |
| Q4-2025 | Schaff trend cycle oversold (<25)<br>SPY above / below SMA50 bullish | SMA 20 vs 200 bearish<br>Not up after 15 days | 5 days | +799.5% | +0.3% | +2.7% |
| Q1-2026 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish | SMA 20 vs 200 bearish<br>Keltner breakout bearish | 5 days | +1044.5% | +0.2% | -4.4% |
| Q2-2026 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish | SMA 20 vs 200 bearish<br>Keltner breakout bearish | 5 days | +1140.2% | +12.7% | +15.1% |
| Q3-2026 | SMA 20 vs 50 bullish<br>WaveTrend cross bullish | SMA 20 vs 200 bearish<br>Keltner breakout bearish | 5 days | +1242.9% | -11.9% | +2.4% |
| Q4-2026 | Not only new insiders<br>Opening gap 2%+ (3 days) bullish | SMA 20 vs 200 bearish<br>Stop-loss 15% | 5 days | +933.8% | +4.6% | -2.8% |

## 3 rules: +25.2%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2020 | SMA 20 vs 50 bullish<br>Williams accumulation/distribution bullish<br>Opening gap 2%+ (3 days) bullish | SMA 50/200 crossed in last 3 days bearish<br>Stop-loss 8%<br>Not up after 30 days | 20 days | +232.2% | -9.9% | -19.6% |
| Q2-2020 | Price vs TEMA20 bullish<br>Stochastic %K vs %D bullish<br>Volume 1.5x+ on an up / down day bullish | EMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 15% | 10 days | +152.9% | +3.4% | +20.6% |
| Q3-2020 | SMA 20 vs 50 bullish<br>10-day rate of change bullish<br>Opening gap 2%+ (3 days) bullish | EMA 50/200 crossed in last 3 days bearish<br>Stop-loss 15%<br>Not up after 30 days | 20 days | +336.1% | -0.8% | +8.7% |
| Q4-2020 | Price vs LSMA20 bullish<br>Stochastic RSI oversold (<20)<br>Opening gap 2%+ (3 days) bullish | EMA 50/200 crossed in last 3 days bearish<br>Stop-loss 8%<br>Not up after 15 days | 45 days | +381.6% | +46.2% | +12.4% |
| Q1-2021 | CEO/CFO/chair-level buyer<br>WaveTrend cross bullish<br>Opening gap 2%+ (3 days) bullish | SMA 20/200 crossed in last 3 days bearish<br>Positive volume index bearish<br>Stop-loss 15% | 60 days | +409.0% | +7.6% | +6.2% |
| Q2-2021 | Stochastic RSI oversold (<20)<br>Volume rate of change bullish<br>Opening gap 2%+ (3 days) bullish | EMA 20/200 crossed in last 3 days bearish<br>Stop-loss 8%<br>Not up after 30 days | 45 days | +698.0% | +12.9% | +8.4% |
| Q3-2021 | Stochastic RSI oversold (<20)<br>Volume rate of change bullish<br>Opening gap 2%+ (3 days) bullish | EMA 20/200 crossed in last 3 days bearish<br>Stop-loss 8%<br>Not up after 30 days | 45 days | +787.3% | -8.8% | +0.6% |
| Q4-2021 | SMA 20 vs 50 bullish<br>10-day rate of change bullish<br>Opening gap 2%+ (3 days) bullish | EMA 20/200 crossed in last 3 days bearish<br>Stop-loss 15%<br>Not up after 30 days | 20 days | +701.1% | +12.7% | +11.1% |
| Q1-2022 | Price vs LSMA20 bullish<br>Ease of movement bullish<br>Volume rate of change bullish | Price vs SMA200 bearish<br>EMA 50/100 crossed in last 3 days bearish<br>Stop-loss 15% | 10 days | +594.7% | -6.2% | -4.6% |
| Q2-2022 | SMA 20 vs 50 bullish<br>Relative volatility index bullish<br>NR7 narrowest range in 7 days | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish<br>Stop-loss 25% | 5 days | +391.4% | -14.1% | -16.1% |
| Q3-2022 | SMA 20 vs 50 bullish<br>Relative volatility index bullish<br>NR7 narrowest range in 7 days | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish<br>Stop-loss 25% | 5 days | +391.7% | -7.3% | -4.9% |
| Q4-2022 | SMA 20 vs 50 bullish<br>Relative volatility index bullish<br>NR7 narrowest range in 7 days | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish<br>Stop-loss 25% | 5 days | +361.5% | +1.3% | +7.6% |
| Q1-2023 | SMA 20 vs 50 bullish<br>Relative volatility index bullish<br>NR7 narrowest range in 7 days | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish<br>Stop-loss 25% | 5 days | +370.8% | +0.8% | +7.5% |
| Q2-2023 | Not only new insiders<br>Schaff trend cycle oversold (<25)<br>Discount / premium zone bullish | EMA 20/200 crossed in last 3 days bearish<br>Stop-loss 8%<br>Not up after 30 days | 5 days | +381.9% | +2.5% | +8.7% |
| Q3-2023 | SMA 20 vs 50 bullish<br>Qstick bullish<br>Up day / down day bullish | SMA 50 vs 200 bearish<br>Keltner breakout bearish<br>Stop-loss 15% | 5 days | +402.4% | -5.1% | -3.2% |
| Q4-2023 | SMA 20 vs 50 bullish<br>Relative volatility index bullish<br>NR7 narrowest range in 7 days | Price vs SMA200 bearish<br>EMA 20/100 crossed in last 3 days bearish<br>Stop-loss 25% | 5 days | +374.2% | -2.2% | +11.6% |
| Q1-2024 | Price above the insider's trade-day price<br>Opening gap 2%+ (3 days) bullish<br>Up day / down day bullish | SMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 25% | 5 days | +436.6% | +6.4% | +10.4% |
| Q2-2024 | Stochastic %K vs %D bullish<br>Weekly pivot point bullish<br>SPY above / below SMA50 bullish | EMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 25% | 5 days | +786.0% | -9.8% | +4.4% |
| Q3-2024 | Stochastic %K vs %D bullish<br>Weekly pivot point bullish<br>SPY above / below SMA50 bullish | EMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 25% | 5 days | +750.2% | +0.5% | +5.8% |
| Q4-2024 | Price vs TEMA20 bullish<br>SMA 20 vs 50 bullish<br>Opening gap 2%+ (3 days) bullish | EMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 15% | 5 days | +640.6% | +8.3% | +2.5% |
| Q1-2025 | SMA 20 vs 50 bullish<br>Bull/bear power bullish<br>Volume imbalance gap (3 days) bullish | SMA 50 vs 200 bearish<br>Keltner breakout bearish<br>Stop-loss 25% | 5 days | +806.2% | -5.0% | -4.3% |
| Q2-2025 | SMA 20 vs 50 bullish<br>Bull/bear power bullish<br>Volume imbalance gap (3 days) bullish | EMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 15% | 5 days | +687.0% | +11.3% | +10.8% |
| Q3-2025 | SMA 20 vs 50 bullish<br>Bull/bear power bullish<br>Volume imbalance gap (3 days) bullish | EMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 15% | 5 days | +773.0% | -1.3% | +8.1% |
| Q4-2025 | SMA 20 vs 50 bullish<br>Bull/bear power bullish<br>Up day / down day bullish | SMA 50 vs 200 bearish<br>Keltner breakout bearish<br>Stop-loss 15% | 5 days | +858.1% | +4.1% | +2.7% |
| Q1-2026 | Stochastic %K vs %D bullish<br>Weekly pivot point bullish<br>SPY above / below SMA50 bullish | EMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 15% | 5 days | +973.1% | -4.2% | -4.4% |
| Q2-2026 | Price above the insider's trade-day price<br>SMA 20 vs 50 bullish<br>Bull/bear power bullish | SMA 50 vs 200 bearish<br>Keltner breakout bearish<br>Stop-loss 15% | 5 days | +977.3% | +14.2% | +15.1% |
| Q3-2026 | Price above the insider's trade-day price<br>SMA 20 vs 50 bullish<br>Bull/bear power bullish | SMA 50 vs 200 bearish<br>Keltner breakout bearish<br>Stop-loss 15% | 5 days | +1152.4% | -11.3% | +2.4% |
| Q4-2026 | Stochastic %K vs %D bullish<br>Weekly pivot point bullish<br>SPY above / below SMA50 bullish | EMA 50/200 crossed in last 3 days bearish<br>12-1 month momentum bearish<br>Stop-loss 15% | 5 days | +975.5% | -7.2% | -2.8% |

## up to 3 rules, chosen on the last 2 years only: +33.8%

| Quarter | Buy when all are true | Sell when any is true | Watch window | On past data | Result | SPY |
|---|---|---|---|---|---|---|
| Q1-2020 | Relative vigor index bullish<br>Forecast oscillator bullish<br>NR7 narrowest range in 7 days | EMA 50/100 crossed in last 3 days bearish<br>Positive volume index bearish | 20 days | +235.5% | -15.7% | -19.6% |
| Q2-2020 | SPY above / below SMA50 bullish | Positive volume index bearish<br>In a fair value gap bearish<br>Equal lows / highs held bearish | 10 days | +65.7% | +9.4% | +20.6% |
| Q3-2020 | SMA 3 vs 10 bullish<br>Positive volume index bullish<br>Opening gap 2%+ (3 days) bullish | MACD histogram bearish<br>ATR falling / rising bearish<br>Discount / premium zone bearish | 20 days | +120.4% | +0.6% | +8.7% |
| Q4-2020 | Price vs McGinley bullish<br>Opening gap 2%+ (3 days) bullish | SMA 5/20 crossed in last 3 days bearish<br>WaveTrend overbought (>60)<br>Mass index bulge bearish | 45 days | +158.6% | +33.9% | +12.4% |
| Q1-2021 | Price vs McGinley bullish<br>Opening gap 2%+ (3 days) bullish | SMA 8/20 crossed in last 3 days bearish<br>RSI(14) overbought (>70)<br>In an order block bearish | 60 days | +303.7% | +6.9% | +6.2% |
| Q2-2021 | 3 down days in a row | Relative momentum index overbought (>75)<br>ATR falling / rising bearish | 45 days | +211.3% | +2.7% | +8.4% |
| Q3-2021 | RSI(2) oversold (<10)<br>Rank correlation index oversold (<-80)<br>Liquidity sweep (3 days) bullish | EMA 50/100 crossed in last 3 days bearish | 45 days | +375.0% | -11.3% | +0.6% |
| Q4-2021 | Rank correlation index oversold (<-80)<br>Range indicator contraction / expansion bullish | EMA 20/200 crossed in last 3 days bearish<br>Not up after 15 days | 20 days | +307.3% | -2.8% | +11.1% |
| Q1-2022 | Price below the insider's trade-day price<br>SMA 10 vs 100 bullish<br>Opening gap 2%+ (3 days) bullish | EMA 50 vs 100 bearish | 10 days | +234.4% | -4.8% | -4.6% |
| Q2-2022 | Price below the insider's trade-day price<br>ATR falling / rising bullish<br>Elder force index bullish | SMA 50/200 crossed in last 3 days bearish<br>Stop-loss 25% | 5 days | +244.4% | -12.3% | -16.1% |
| Q3-2022 | 25%+ below ~52-week high | SMA 10/50 crossed in last 3 days bearish<br>120-day rate of change bearish<br>Ulcer index calm / stressed bearish | 5 days | +164.5% | -2.5% | -4.9% |
| Q4-2022 | 25%+ below ~52-week high | Keltner breakout bearish<br>120-day rate of change bearish<br>Ulcer index calm / stressed bearish | 5 days | +122.5% | -1.1% | +7.6% |
| Q1-2023 | Price below the insider's trade-day price | 60-day rate of change bearish<br>Opening gap 2%+ (3 days) bearish<br>SPY above / below SMA200 bearish | 5 days | +71.1% | -6.7% | +7.5% |
| Q2-2023 | Relative momentum index oversold (<30) | 120-day rate of change bearish<br>Intraday momentum index overbought (>70)<br>Volatility ≤ 40% / > 100% bearish | 5 days | +46.1% | +6.9% | +8.7% |
| Q3-2023 | 12-1 month momentum bullish<br>Market facilitation index green / squat bullish<br>Down day | 12-1 month momentum bearish | 5 days | +55.4% | +0.1% | -3.2% |
| Q4-2023 | Price below the insider's trade-day price<br>120-day rate of change bullish<br>ATR falling / rising bullish | 12-1 month momentum bearish | 5 days | +48.6% | +10.0% | +11.6% |
| Q1-2024 | SMA 50 vs 200 bullish<br>Fisher transform cross bullish<br>Choppiness: trending / choppy bullish | 12-1 month momentum bearish | 5 days | +90.5% | +25.1% | +10.4% |
| Q2-2024 | SMA 50 vs 200 bullish<br>SMI ergodic oscillator bullish<br>Market facilitation index green / squat bullish | EMA 50 vs 200 bearish<br>12-1 month momentum bearish | 5 days | +189.5% | -15.2% | +4.4% |
| Q3-2024 | EMA 50 vs 200 bullish<br>Market facilitation index green / squat bullish<br>Opening gap 2%+ (3 days) bullish | EMA 50 vs 200 bearish | 5 days | +152.2% | -1.4% | +5.8% |
| Q4-2024 | 12-1 month momentum bullish<br>Bull/bear power bullish | SMA 20/100 crossed in last 3 days bearish | 5 days | +161.4% | +2.2% | +2.5% |
| Q1-2025 | EMA 20 vs 200 bullish<br>Relative strength vs SPY (50-day) bullish<br>SPY above / below SMA200 bullish | SMA 50 vs 200 bearish<br>12-1 month momentum bearish<br>Not up after 15 days | 5 days | +191.9% | -8.8% | -4.3% |
| Q2-2025 | 12-1 month momentum bullish<br>SPY above / below SMA200 bullish | EMA 50 vs 200 bearish<br>Not up after 30 days | 5 days | +142.4% | +17.6% | +10.8% |
| Q3-2025 | 120-day rate of change bullish | SMA 10/50 crossed in last 3 days bearish<br>12-1 month momentum bearish | 5 days | +136.8% | +17.6% | +8.1% |
| Q4-2025 | 120-day rate of change bullish<br>12-1 month momentum bullish<br>Relative strength vs SPY (50-day) bullish | EMA 50/100 crossed in last 3 days bearish | 5 days | +219.0% | +7.1% | +2.7% |
| Q1-2026 | Price vs SMA200 bullish<br>EMA 50 vs 100 bullish | SMA 20 vs 100 bearish<br>Trailing stop 25% | 5 days | +154.3% | -9.4% | -4.4% |
| Q2-2026 | Not only new insiders | SMA 20/100 crossed in last 3 days bearish<br>120-day rate of change bearish | 5 days | +154.2% | +5.5% | +15.1% |
| Q3-2026 | Price vs McGinley bullish | SMA 50 vs 100 bearish<br>Stop-loss 25%<br>Hold at most 60 days | 5 days | +169.5% | -5.6% | +2.4% |
| Q4-2026 | Market structure (BOS/CHoCH) bullish | 12-1 month momentum bearish<br>TD sequential 9 bearish | 5 days | +143.6% | -1.3% | -2.8% |
