require('dotenv').config();
const express = require('express');
const axios = require('axios');
const TelegramBot = require('node-telegram-bot-api');
const { RSI, EMA } = require('technicalindicators');

const app = express();
app.use(express.json());

// ===== TELEGRAM BOT =====
const bot = new TelegramBot(process.env.TELEGRAM_TOKEN, {
  polling: true,
});

// ===== COINS =====
const coins = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT'];

// ===== GET CANDLES =====
async function getCandles(symbol, interval) {
  try {
    const res = await axios.get(
      'https://api.binance.com/api/v3/klines',
      {
        params: { symbol, interval, limit: 100 },
      },
    );
    return res.data.map((c) => ({
      close: parseFloat(c[4]),
      high: parseFloat(c[2]),
      low: parseFloat(c[3]),
    }));
  } catch (err) {
    console.error('Candles error:', err.message);
    return [];
  }
}

// ===== RSI & EMA =====
function calculateRSI(closes) {
  return RSI.calculate({ values: closes, period: 14 });
}

function calculateEMA(closes) {
  return EMA.calculate({ values: closes, period: 50 });
}

// ===== SUPPORT / RESISTANCE =====
function getSR(data) {
  return {
    resistance: Math.max(...data.map((d) => d.high)),
    support: Math.min(...data.map((d) => d.low)),
  };
}

// ===== NEWS SENTIMENT =====
async function getNewsSentiment() {
  try {
    const res = await axios.get(
      `https://newsapi.org/v2/everything?q=crypto&apiKey=${process.env.NEWS_API_KEY}`,
    );

    let bullish = 0,
      bearish = 0;

    res.data.articles.slice(0, 5).forEach((a) => {
      const t = (
        (a.title || '') + (a.description || '')
      ).toLowerCase();
      if (t.includes('rise') || t.includes('bull')) bullish++;
      if (t.includes('fall') || t.includes('crash')) bearish++;
    });

    if (bullish > bearish) return 'BULLISH';
    if (bearish > bullish) return 'BEARISH';
    return 'NEUTRAL';
  } catch (err) {
    console.error('News error:', err.message);
    return 'NEUTRAL';
  }
}

// ===== AI FILTER =====
async function getAIDecision(data) {
  try {
    const res = await axios.post(
      'https://api.openai.com/v1/chat/completions',
      {
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content:
              'You are a professional crypto trader. Reply only BUY, SELL, or REJECT.',
          },
          {
            role: 'user',
            content: `
Symbol: ${data.symbol}
Signal: ${data.signal}
RSI: ${data.rsi}
Trend EMA: ${data.ema}
Support: ${data.support}
Resistance: ${data.resistance}
News: ${data.sentiment}
`,
          },
        ],
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        },
      },
    );

    return res.data.choices[0].message.content.trim();
  } catch (err) {
    console.error('AI decision error:', err.message);
    return 'REJECT';
  }
}

// ===== ANALYSIS =====
async function analyzeCoin(symbol) {
  const timeframes = ['15m', '1h', '4h'];
  let confirmations = 0;
  let final = null;

  for (let tf of timeframes) {
    const data = await getCandles(symbol, tf);
    if (!data.length) continue;

    const closes = data.map((d) => d.close);
    const rsi = calculateRSI(closes).pop();
    const ema = calculateEMA(closes).pop();
    const price = closes.at(-1);

    if (!rsi || !ema) continue;

    const { support, resistance } = getSR(data);

    let signal = null;
    if (rsi < 35 && price > ema && price <= support * 1.03)
      signal = 'BUY';
    if (rsi > 65 && price < ema && price >= resistance * 0.97)
      signal = 'SELL';

    if (signal) {
      confirmations++;
      final = {
        symbol,
        price,
        rsi,
        ema,
        support,
        resistance,
        signal,
      };
    }
  }

  if (confirmations < 2 || !final) return null;

  const sentiment = await getNewsSentiment();
  final.sentiment = sentiment;

  // News filter
  if (final.signal === 'BUY' && sentiment === 'BEARISH') return null;
  if (final.signal === 'SELL' && sentiment === 'BULLISH') return null;

  // AI filter
  const ai = await getAIDecision(final);
  if (ai === 'REJECT') return null;

  return generateTrade(final);
}

// ===== TRADE LEVELS =====
function generateTrade(d) {
  let entry = d.price,
    sl,
    target;

  if (d.signal === 'BUY') {
    sl = d.support * 0.97;
    target = entry + (entry - sl) * 3;
  } else {
    sl = d.resistance * 1.03;
    target = entry - (sl - entry) * 3;
  }

  return { ...d, entry, sl, target };
}

// ===== SEND SIGNAL =====
async function sendSignal(d) {
  const msg = `
🚨 *ULTIMATE AI SIGNAL*

🪙 ${d.symbol}
📊 ${d.signal}
📰 ${d.sentiment}

💰 Entry: ${d.entry.toFixed(2)}
🛑 SL: ${d.sl.toFixed(2)}
🎯 Target: ${d.target.toFixed(2)}

🤖 AI Verified ✅
`;

  try {
    console.log('💡 Sending to channel:', d.symbol);
    await bot.sendMessage(process.env.CHANNEL_ID, msg, {
      parse_mode: 'Markdown',
    });
    console.log('✅ Message sent to channel for', d.symbol);
  } catch (err) {
    console.error('Channel send error:', err.message);
  }
}

// ===== AUTO SIGNAL LOOP =====
async function autoSignals() {
  console.log('⏳ Starting analysis cycle...');
  for (let coin of coins) {
    const s = await analyzeCoin(coin);
    if (s) {
      console.log(`💡 Signal found for ${coin}:`, s.signal);
      await sendSignal(s);
      await new Promise((r) => setTimeout(r, 2000));
    } else {
      console.log(
        `⚪ No strong signal for ${coin}, analyzing next coin...`,
      );
    }
  }
  console.log('✅ Analysis cycle complete\n');
}

// Run every 3 minutes
setInterval(autoSignals, 3 * 60 * 1000);

// ===== TELEGRAM START COMMAND =====
bot.on('message', (msg) => {
  const chatId = msg.chat.id;
  const text = msg.text;

  if (!text) return;

  if (text === '/start') {
    return bot.sendMessage(
      chatId,
      '🤖 Bot is running! Type /signal to get latest trade.',
    );
  }

  if (text === '/signal') {
    analyzeCoin('BTCUSDT').then((signal) => {
      if (!signal)
        return bot.sendMessage(chatId, '⚪ No strong signal now');
      bot.sendMessage(
        chatId,
        `
📊 ${signal.symbol}
${signal.signal}

Entry: ${signal.entry.toFixed(2)}
SL: ${signal.sl.toFixed(2)}
Target: ${signal.target.toFixed(2)}
      `,
      );
    });
    return;
  }

  bot.sendMessage(chatId, 'Send /signal to get trade.');
});

// ===== SERVER =====
app.listen(process.env.PORT, () => {
  console.log('🚀 ULTIMATE BOT RUNNING on port', process.env.PORT);
});
