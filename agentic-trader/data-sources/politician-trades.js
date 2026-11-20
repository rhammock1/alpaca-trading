/*
 * Fetches politician trading data from public sources
 */

const log = require('../../utils/log');

/**
 * @description Fetches recent politician trades from Capitol Trades or similar source
 * @returns {Array} Array of recent politician trades
 */
async function fetchPoliticianTrades() {
  try {
    log('info', 'Fetching politician trades...');

    // Note: You'll need to integrate with a real API like QuiverQuant, Capitol Trades, or similar
    // For now, this is a placeholder structure showing what data we'd collect

    // Example structure of what we'd return:
    // const trades = [
    //   {
    //     politician: 'Senator Name',
    //     transaction_type: 'purchase',
    //     ticker: 'AAPL',
    //     amount_range: '$15,001 - $50,000',
    //     transaction_date: '2024-01-15',
    //     disclosure_date: '2024-01-30',
    //     asset_description: 'Apple Inc - Common Stock'
    //   }
    // ];

    log('warn', 'Politician trade fetching is not yet implemented. Please integrate with QuiverQuant or Capitol Trades API.');
    return [];
  } catch(err) {
    log('error', 'Error fetching politician trades:', err);
    return [];
  }
}

/**
 * @description Analyzes politician trades to find actionable insights
 * @param {Array} trades - Array of politician trades
 * @returns {Array} Filtered and analyzed trades worth considering
 */
function analyzePoliticianTrades(trades) {
  if(!trades || trades.length === 0) {
    return [];
  }

  // Filter for recent purchases (not sales)
  const recentPurchases = trades.filter(trade => {
    const daysSinceTransaction = (new Date() - new Date(trade.transaction_date)) / (1000 * 60 * 60 * 24);
    return trade.transaction_type === 'purchase' && daysSinceTransaction <= 30;
  });

  // Group by ticker to find consensus
  const tickerCounts = {};
  recentPurchases.forEach(trade => {
    if(!tickerCounts[trade.ticker]) {
      tickerCounts[trade.ticker] = {
        count: 0,
        trades: [],
      };
    }
    tickerCounts[trade.ticker].count += 1;
    tickerCounts[trade.ticker].trades.push(trade);
  });

  // Return tickers with multiple politician purchases
  return Object.entries(tickerCounts)
    .filter(([, data]) => data.count >= 2)
    .map(([ticker, data]) => ({
      ticker,
      purchaseCount: data.count,
      trades: data.trades,
    }));
}

module.exports = {
  fetchPoliticianTrades,
  analyzePoliticianTrades,
};
