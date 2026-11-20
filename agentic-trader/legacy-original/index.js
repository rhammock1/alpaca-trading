/*
 * AI-Powered Agentic Trading System
 * Gathers information from trusted sources and makes autonomous trading decisions
 */

require('dotenv').config();
const Alpaca = require('@alpacahq/alpaca-trade-api');
const log = require('../utils/log');
const {
  awaitMarketOpen,
  cancelExistingOrders,
  cacheAlpacaInstance,
  submitOrder,
  getMarketClose,
} = require('../utils');
const DecisionEngine = require('./decision-engine');
const {fetchPoliticianTrades, analyzePoliticianTrades} = require('./data-sources/politician-trades');
const {fetchNews, analyzeNewsSentiment, fetchMarketSentiment} = require('./data-sources/news');
const CONFIG = require('./config.json');

const {APCA_API_KEY_ID, APCA_API_SECRET_KEY, ANTHROPIC_API_KEY, NODE_ENV} = process.env;
const MINUTE = 60000;

class AgenticTrader {
  constructor({keyId, secretKey, claudeApiKey, paper = true}) {
    this.alpaca = new Alpaca({
      keyId,
      secretKey,
      paper,
      usePolygon: false,
    });

    this.decisionEngine = new DecisionEngine({apiKey: claudeApiKey});
    this.config = CONFIG;
    this.time_to_close = null;
    this.activePositions = {};
    this.tradeHistory = [];
    this.lastPoliticianCheck = 0;
    this.lastNewsCheck = 0;
    this.lastSentimentCheck = 0;

    cacheAlpacaInstance(this.alpaca);
  }

  async run() {
    log('info', '🤖 AI Trading Agent Starting...');
    log('info', `Max budget per trade: $${this.config.maxBudgetPerTrade}`);
    log('info', `Max total budget: $${this.config.maxTotalBudget}`);
    log('info', `Update interval: ${this.config.updateIntervalMinutes} minutes`);

    // Cancel any existing orders
    await cancelExistingOrders();

    // Wait for market to open
    log('info', 'Waiting for market to open...');
    this.time_to_close = await awaitMarketOpen(this.time_to_close);
    log('info', '✅ Market is open. Beginning autonomous trading...');

    // Start the main trading loop
    await this.tradingLoop();
  }

  /**
   * @description Main trading loop that runs continuously
   */
  async tradingLoop() {
    const interval = this.config.updateIntervalMinutes * MINUTE;
    let loopCount = 0;

    const loop = async () => {
      try {
        loopCount += 1;
        log('info', `\n━━━━ Trading Loop #${loopCount} ━━━━`);

        // Check if market is closing soon
        this.time_to_close = await getMarketClose();
        if(this.time_to_close < (MINUTE * 15)) {
          log('info', '🔔 Market closing soon. Closing all positions...');
          await this.closeAllPositions();
          log('info', '💤 Sleeping until next trading day...');
          clearInterval(handle);
          setTimeout(() => this.run(), MINUTE * 15);
          return;
        }

        // Gather data from all sources
        await this.gatherAndAnalyze();

        // Monitor existing positions
        await this.monitorPositions();

        // Generate periodic summary
        if(loopCount % 4 === 0) {
          await this.generatePeriodicSummary();
        }
      } catch(err) {
        log('error', 'Error in trading loop:', err);
      }
    };

    // Run immediately, then on interval
    await loop();
    const handle = setInterval(loop, interval);
  }

  /**
   * @description Gathers data from all sources and analyzes opportunities
   */
  async gatherAndAnalyze() {
    const now = Date.now();
    let politicianData = [];
    let newsData = {};
    let marketSentiment = null;

    // Fetch politician trades if enabled and interval elapsed
    if(this.config.dataSources.politicianTrades.enabled) {
      const politicianInterval = this.config.dataSources.politicianTrades.checkIntervalMinutes * MINUTE;
      if(now - this.lastPoliticianCheck >= politicianInterval) {
        log('info', '📊 Checking politician trades...');
        const trades = await fetchPoliticianTrades();
        politicianData = analyzePoliticianTrades(trades);
        this.lastPoliticianCheck = now;

        if(politicianData.length > 0) {
          log('info', `Found ${politicianData.length} stocks with multiple politician purchases`);
          // Analyze each opportunity
          for(const opportunity of politicianData) {
            await this.analyzeOpportunity(opportunity.ticker, {politicianTrades: opportunity.trades});
          }
        }
      }
    }

    // Fetch news if enabled and interval elapsed
    if(this.config.dataSources.news.enabled) {
      const newsInterval = this.config.dataSources.news.checkIntervalMinutes * MINUTE;
      if(now - this.lastNewsCheck >= newsInterval) {
        log('info', '📰 Checking financial news...');
        // Get news for stocks we're tracking or have positions in
        const watchlist = Object.keys(this.activePositions);
        if(watchlist.length > 0) {
          const news = await fetchNews(watchlist);
          newsData = analyzeNewsSentiment(news);
          this.lastNewsCheck = now;

          // Check if any news affects our positions
          for(const ticker of Object.keys(newsData)) {
            if(newsData[ticker].sentimentScore < -0.5) {
              log('warn', `⚠️  Negative news detected for ${ticker}. Reassessing position...`);
              await this.reassessPosition(ticker, newsData[ticker]);
            }
          }
        }
      }
    }

    // Fetch market sentiment if enabled
    if(this.config.dataSources.marketSentiment.enabled) {
      const sentimentInterval = this.config.dataSources.marketSentiment.checkIntervalMinutes * MINUTE;
      if(now - this.lastSentimentCheck >= sentimentInterval) {
        log('info', '🌡️  Checking market sentiment...');
        marketSentiment = await fetchMarketSentiment();
        this.lastSentimentCheck = now;
      }
    }
  }

  /**
   * @description Analyzes a specific trading opportunity
   * @param {string} ticker - Stock symbol
   * @param {Object} additionalContext - Extra context like politician trades, news, etc.
   */
  async analyzeOpportunity(ticker, additionalContext = {}) {
    try {
      log('info', `\n🔍 Analyzing opportunity: ${ticker}`);

      // Get current price and technical data
      const quote = await this.alpaca.getLatestTrade(ticker);
      const currentPrice = quote.Price;

      // Get account info
      const account = await this.alpaca.getAccount();
      const accountBalance = parseFloat(account.buying_power);
      const positions = await this.alpaca.getPositions();

      // Build context for decision engine
      const context = {
        ticker,
        currentPrice,
        politicianTrades: additionalContext.politicianTrades || [],
        newsData: additionalContext.newsData || null,
        marketSentiment: additionalContext.marketSentiment || null,
        technicalIndicators: additionalContext.technicalIndicators || null,
        accountBalance,
        currentPositions: positions,
      };

      // Get AI decision
      const decision = await this.decisionEngine.analyzeAndDecide(context);

      // Log the decision and reasoning
      log('info', `\n📋 Decision for ${ticker}:`);
      log('info', `   Action: ${decision.action.toUpperCase()}`);
      log('info', `   Confidence: ${(decision.confidence * 100).toFixed(1)}%`);
      log('info', `   Timeframe: ${decision.timeframe}`);
      log('info', `   Reasoning: ${decision.reasoning}`);

      // Execute decision if confidence is high enough
      if(decision.confidence >= this.config.tradingRules.minConfidenceScore) {
        await this.executeDecision(ticker, decision, currentPrice);
      } else {
        log('info', `❌ Confidence too low (${decision.confidence.toFixed(2)} < ${this.config.tradingRules.minConfidenceScore}). No action taken.`);
      }
    } catch(err) {
      log('error', `Error analyzing ${ticker}:`, err);
    }
  }

  /**
   * @description Executes a trading decision
   * @param {string} ticker - Stock symbol
   * @param {Object} decision - AI decision object
   * @param {number} currentPrice - Current stock price
   */
  async executeDecision(ticker, decision, currentPrice) {
    try {
      // Check if we have room for more positions
      const positions = await this.alpaca.getPositions();
      if(decision.action === 'buy' && positions.length >= this.config.tradingRules.maxPositionsOpen) {
        log('warn', `⚠️  Max positions reached (${this.config.tradingRules.maxPositionsOpen}). Cannot open new position.`);
        return;
      }

      // Calculate position size
      let positionSize = decision.positionSize || this.config.maxBudgetPerTrade;
      positionSize = Math.min(positionSize, this.config.maxBudgetPerTrade);

      const quantity = Math.floor(positionSize / currentPrice);

      if(quantity <= 0) {
        log('warn', 'Position size too small to execute.');
        return;
      }

      // Execute trade
      if(decision.action === 'buy') {
        log('info', `\n💰 EXECUTING BUY ORDER`);
        log('info', `   Ticker: ${ticker}`);
        log('info', `   Quantity: ${quantity} shares`);
        log('info', `   Est. Cost: $${(quantity * currentPrice).toFixed(2)}`);
        log('info', `   Timeframe: ${decision.timeframe}`);

        const success = await submitOrder({
          quantity,
          stock: ticker,
          side: 'buy',
          type: 'market',
        });

        if(success) {
          this.activePositions[ticker] = {
            quantity,
            entryPrice: currentPrice,
            timeframe: decision.timeframe,
            stopLoss: decision.stopLoss,
            takeProfit: decision.takeProfit,
            reasoning: decision.reasoning,
            entryTime: new Date(),
          };

          this.tradeHistory.push({
            ticker,
            action: 'buy',
            quantity,
            price: currentPrice,
            timestamp: new Date(),
            reasoning: decision.reasoning,
          });

          log('info', '✅ Order executed successfully!');
        }
      } else if(decision.action === 'sell' && this.activePositions[ticker]) {
        log('info', `\n💸 EXECUTING SELL ORDER`);
        log('info', `   Ticker: ${ticker}`);
        log('info', `   Quantity: ${this.activePositions[ticker].quantity} shares`);

        const success = await submitOrder({
          quantity: this.activePositions[ticker].quantity,
          stock: ticker,
          side: 'sell',
          type: 'market',
        });

        if(success) {
          const profit = (currentPrice - this.activePositions[ticker].entryPrice) * this.activePositions[ticker].quantity;
          log('info', `   Profit/Loss: $${profit.toFixed(2)}`);

          this.tradeHistory.push({
            ticker,
            action: 'sell',
            quantity: this.activePositions[ticker].quantity,
            price: currentPrice,
            profit,
            timestamp: new Date(),
            reasoning: decision.reasoning,
          });

          delete this.activePositions[ticker];
          log('info', '✅ Position closed successfully!');
        }
      }
    } catch(err) {
      log('error', `Error executing decision for ${ticker}:`, err);
    }
  }

  /**
   * @description Monitors existing positions for stop loss / take profit
   */
  async monitorPositions() {
    const tickers = Object.keys(this.activePositions);
    if(tickers.length === 0) {
      return;
    }

    log('info', `\n👀 Monitoring ${tickers.length} active position(s)...`);

    for(const ticker of tickers) {
      try {
        const position = this.activePositions[ticker];
        const quote = await this.alpaca.getLatestTrade(ticker);
        const currentPrice = quote.Price;
        const priceChange = (currentPrice - position.entryPrice) / position.entryPrice;

        log('info', `   ${ticker}: Entry $${position.entryPrice.toFixed(2)} → Current $${currentPrice.toFixed(2)} (${(priceChange * 100).toFixed(2)}%)`);

        // Check stop loss
        if(priceChange <= -position.stopLoss) {
          log('warn', `   🛑 Stop loss triggered for ${ticker}!`);
          await this.executeDecision(ticker, {action: 'sell', confidence: 1.0, reasoning: 'Stop loss triggered'}, currentPrice);
        }
        // Check take profit
        else if(priceChange >= position.takeProfit) {
          log('info', `   🎯 Take profit target reached for ${ticker}!`);
          await this.executeDecision(ticker, {action: 'sell', confidence: 1.0, reasoning: 'Take profit target reached'}, currentPrice);
        }
      } catch(err) {
        log('error', `Error monitoring ${ticker}:`, err);
      }
    }
  }

  /**
   * @description Reassesses a position based on new information
   * @param {string} ticker - Stock symbol
   * @param {Object} newsData - News data for the ticker
   */
  async reassessPosition(ticker, newsData) {
    if(!this.activePositions[ticker]) {
      return;
    }

    // Get AI opinion on whether to hold or sell
    await this.analyzeOpportunity(ticker, {newsData});
  }

  /**
   * @description Closes all positions (used before market close)
   */
  async closeAllPositions() {
    const tickers = Object.keys(this.activePositions);
    for(const ticker of tickers) {
      try {
        const quote = await this.alpaca.getLatestTrade(ticker);
        await this.executeDecision(ticker, {action: 'sell', confidence: 1.0, reasoning: 'Market closing'}, quote.Price);
      } catch(err) {
        log('error', `Error closing position ${ticker}:`, err);
      }
    }
  }

  /**
   * @description Generates a periodic summary report
   */
  async generatePeriodicSummary() {
    log('info', '\n📊 ━━━━ PERIODIC SUMMARY ━━━━');
    log('info', `Active Positions: ${Object.keys(this.activePositions).length}`);
    log('info', `Total Trades: ${this.tradeHistory.length}`);

    if(this.tradeHistory.length > 0) {
      const recentTrades = this.tradeHistory.slice(-10);
      const summary = await this.decisionEngine.generateSummaryReport(recentTrades);
      log('info', '\n' + summary);
    }
  }
}

const run = () => {
  log('warn', 'Running AI Agentic Trader');

  if(!ANTHROPIC_API_KEY) {
    log('error', 'ANTHROPIC_API_KEY is required in .env file');
    process.exit(1);
  }

  const trader = new AgenticTrader({
    keyId: APCA_API_KEY_ID,
    secretKey: APCA_API_SECRET_KEY,
    claudeApiKey: ANTHROPIC_API_KEY,
    paper: NODE_ENV !== 'production',
  });

  trader.run();
};

const name = () => 'AI Agentic Trader';

module.exports = {run, name};
