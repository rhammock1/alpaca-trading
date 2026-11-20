# AI Agentic Trader

An autonomous AI-powered trading agent that gathers information from trusted sources and makes intelligent trading decisions using Claude AI.

## Features

- **AI-Powered Decision Making**: Uses Claude 3.5 Sonnet to analyze market data and make informed trading decisions
- **Multiple Data Sources**:
  - Politician trade tracking
  - Financial news analysis
  - Market sentiment monitoring
  - Technical indicators
- **Autonomous Operation**: Runs continuously, monitoring opportunities and managing positions
- **Risk Management**: Built-in stop loss, take profit, and position sizing
- **Real-time Notifications**: Detailed logging of all decisions and actions
- **Budget Management**: Configurable limits per trade and total exposure

## Setup

### 1. Environment Variables

Add to your `.env` file:

```bash
# Alpaca API (existing)
APCA_API_KEY_ID=your_alpaca_key
APCA_API_SECRET_KEY=your_alpaca_secret

# Anthropic Claude API (new)
ANTHROPIC_API_KEY=your_anthropic_api_key

# Optional: Node environment
NODE_ENV=development  # or 'production' for live trading
```

### 2. Configuration

Edit `agentic-trader/config.json` to customize:

- `maxBudgetPerTrade`: Maximum $ amount per single trade
- `maxTotalBudget`: Maximum total exposure across all positions
- `riskTolerance`: "conservative", "moderate", or "aggressive"
- `updateIntervalMinutes`: How often to check for opportunities
- `minConfidenceScore`: Minimum AI confidence (0-1) required to execute trades
- `maxPositionsOpen`: Maximum number of concurrent positions

### 3. Data Source Integration (Optional)

The agent includes placeholders for external data sources. To fully activate:

#### Politician Trades
- Integrate with [QuiverQuant API](https://www.quiverquant.com/) or [Capitol Trades](https://www.capitoltrades.com/)
- Update `data-sources/politician-trades.js` with API calls

#### News & Sentiment
- Integrate with [NewsAPI](https://newsapi.org/) or Alpaca News API
- Update `data-sources/news.js` with API calls

## Usage

### Running the Agent

The agent can be run from the main index.js:

```bash
# Interactive selection
node index.js

# Direct execution (will be option 5 once integrated)
node index.js 5
```

Or run directly:

```bash
node agentic-trader/index.js
```

### What the Agent Does

1. **Waits for Market Open**: Ensures market is active before trading
2. **Gathers Intelligence**:
   - Checks for new politician trades
   - Analyzes financial news
   - Monitors market sentiment
3. **AI Analysis**: Sends all data to Claude for decision-making
4. **Executes Trades**: Based on AI recommendations with high confidence
5. **Monitors Positions**: Continuously tracks open positions for stop loss/take profit
6. **Provides Updates**: Logs all decisions and reasoning in real-time
7. **Daily Summaries**: Generates performance reports

### Example Output

```
🤖 AI Trading Agent Starting...
Max budget per trade: $1000
Max total budget: $5000
Update interval: 30 minutes

━━━━ Trading Loop #1 ━━━━
📊 Checking politician trades...
Found 2 stocks with multiple politician purchases

🔍 Analyzing opportunity: AAPL

📋 Decision for AAPL:
   Action: BUY
   Confidence: 85.3%
   Timeframe: medium
   Reasoning: Multiple bipartisan purchases by senators in technology committee,
   positive earnings outlook, and strong technical indicators suggest upward momentum.

💰 EXECUTING BUY ORDER
   Ticker: AAPL
   Quantity: 5 shares
   Est. Cost: $875.50
   Timeframe: medium
✅ Order executed successfully!

👀 Monitoring 1 active position(s)...
   AAPL: Entry $175.10 → Current $176.45 (+0.77%)
```

## Architecture

### Decision Engine (`decision-engine.js`)
- Interfaces with Claude API
- Builds context-rich prompts with all available data
- Parses AI responses into actionable decisions
- Generates summary reports

### Data Sources (`data-sources/`)
- `politician-trades.js`: Fetches and analyzes Congressional trading data
- `news.js`: Fetches news and performs sentiment analysis

### Main Agent (`index.js`)
- Orchestrates the entire trading loop
- Manages positions and monitors risk
- Executes trades based on AI decisions
- Provides real-time logging and notifications

## Trading Strategy

The agent uses a hybrid approach:

1. **Quick Trades**: React to breaking news or sudden politician trade disclosures
2. **Medium-term Holds**: Based on fundamental analysis and multiple data points
3. **Long-term Positions**: High-confidence plays with strong technical and fundamental support

## Risk Management

- **Stop Loss**: Automatically closes positions at configurable loss threshold
- **Take Profit**: Locks in gains at target levels
- **Position Sizing**: Limits exposure per trade and total portfolio
- **Confidence Filtering**: Only executes high-confidence decisions
- **Market Close Protection**: Closes all positions before market close

## Safety Features

- **Paper Trading by Default**: Only trades real money in production mode
- **Budget Limits**: Hard caps on spending
- **Position Limits**: Maximum number of concurrent positions
- **Continuous Monitoring**: Actively manages all open positions
- **Detailed Logging**: Full audit trail of all decisions

## Integration with Main Project

To add to the main index.js strategy selector, the agent is ready to be registered as option 5:

```javascript
const agenticTrader = require('./agentic-trader');

const programs = {
  1: longShortExample,
  2: meanRevisionExample,
  3: politicianTracker,
  4: cryptoTrader,
  5: agenticTrader,  // Add this
};
```

## Notes

- Always test in paper trading mode first
- The AI makes autonomous decisions - monitor closely initially
- Data source integrations are placeholders - connect real APIs for full functionality
- Adjust config.json based on your risk tolerance and capital
- Review trading history and summaries regularly

## Future Enhancements

- [ ] Technical indicator integration (RSI, MACD, etc.)
- [ ] Social media sentiment analysis
- [ ] Backtesting capabilities
- [ ] Portfolio rebalancing
- [ ] Multi-timeframe analysis
- [ ] Options trading support
- [ ] Advanced risk metrics (Sharpe ratio, etc.)
