/*
 * AI-powered decision engine using Claude API
 */

const Anthropic = require('@anthropic-ai/sdk');
const log = require('../utils/log');

class DecisionEngine {
  constructor({apiKey}) {
    if(!apiKey) {
      throw new Error('Claude API key is required');
    }
    this.anthropic = new Anthropic({apiKey});
    this.conversationHistory = [];
  }

  /**
   * @description Analyzes trading opportunity and decides on action
   * @param {Object} context - Trading context including market data, news, etc.
   * @returns {Object} Trading decision with reasoning
   */
  async analyzeAndDecide(context) {
    try {
      const {
        ticker,
        currentPrice,
        politicianTrades,
        newsData,
        marketSentiment,
        technicalIndicators,
        accountBalance,
        currentPositions,
      } = context;

      log('info', `Analyzing trading opportunity for ${ticker}...`);

      const prompt = this.buildAnalysisPrompt({
        ticker,
        currentPrice,
        politicianTrades,
        newsData,
        marketSentiment,
        technicalIndicators,
        accountBalance,
        currentPositions,
      });

      const message = await this.anthropic.messages.create({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 2000,
        temperature: 0.3,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
      });

      const response = message.content[0].text;
      log('debug', 'Claude response:', response);

      // Parse the response
      const decision = this.parseDecision(response);

      // Log the decision with reasoning
      log('info', `Decision for ${ticker}:`, {
        action: decision.action,
        confidence: decision.confidence,
        timeframe: decision.timeframe,
        reasoning: decision.reasoning,
      });

      return decision;
    } catch(err) {
      log('error', 'Error in decision engine:', err);
      return {
        action: 'hold',
        confidence: 0,
        reasoning: 'Error occurred during analysis',
      };
    }
  }

  /**
   * @description Builds the analysis prompt for Claude
   * @param {Object} data - All relevant trading data
   * @returns {string} Formatted prompt
   */
  buildAnalysisPrompt(data) {
    const {
      ticker,
      currentPrice,
      politicianTrades,
      newsData,
      marketSentiment,
      technicalIndicators,
      accountBalance,
      currentPositions,
    } = data;

    return `You are an expert trading analyst. Analyze the following information and provide a trading recommendation.

STOCK: ${ticker}
CURRENT PRICE: $${currentPrice}

POLITICIAN TRADING DATA:
${politicianTrades && politicianTrades.length > 0
    ? politicianTrades.map(pt => `- ${pt.politician} ${pt.transaction_type} on ${pt.transaction_date} (${pt.amount_range})`).join('\n')
    : 'No recent politician trades'}

NEWS & SENTIMENT:
${newsData && newsData.articles
    ? newsData.articles.slice(0, 3).map(n => `- ${n.headline} (${n.sentiment})`).join('\n')
    : 'No recent news'}
Overall Sentiment Score: ${newsData?.sentimentScore || 'N/A'}

MARKET SENTIMENT:
${marketSentiment ? JSON.stringify(marketSentiment, null, 2) : 'Not available'}

TECHNICAL INDICATORS:
${technicalIndicators ? JSON.stringify(technicalIndicators, null, 2) : 'Not available'}

ACCOUNT INFO:
- Available Balance: $${accountBalance}
- Current Positions: ${currentPositions?.length || 0}

Please provide your analysis in the following JSON format:
{
  "action": "buy|sell|hold",
  "confidence": 0.0-1.0,
  "timeframe": "quick|medium|long",
  "positionSize": number (dollar amount to invest),
  "reasoning": "detailed explanation of your decision",
  "riskFactors": ["list", "of", "risks"],
  "stopLoss": percentage as decimal,
  "takeProfit": percentage as decimal
}

Consider:
1. Politician trades can indicate insider knowledge but may be delayed
2. News sentiment and market conditions
3. Risk management and position sizing
4. Whether this is a short-term trade opportunity or long-term hold
5. Current portfolio diversification

Provide only the JSON response, no additional text.`;
  }

  /**
   * @description Parses Claude's response into a structured decision
   * @param {string} response - Claude's response
   * @returns {Object} Parsed trading decision
   */
  parseDecision(response) {
    try {
      // Extract JSON from response (in case there's extra text)
      const jsonMatch = response.match(/\{[\s\S]*\}/);
      if(!jsonMatch) {
        throw new Error('No JSON found in response');
      }

      const decision = JSON.parse(jsonMatch[0]);

      // Validate required fields
      if(!decision.action || !decision.confidence || !decision.reasoning) {
        throw new Error('Missing required fields in decision');
      }

      // Set defaults
      decision.timeframe = decision.timeframe || 'medium';
      decision.riskFactors = decision.riskFactors || [];
      decision.stopLoss = decision.stopLoss || 0.05;
      decision.takeProfit = decision.takeProfit || 0.15;

      return decision;
    } catch(err) {
      log('error', 'Error parsing decision:', err);
      return {
        action: 'hold',
        confidence: 0,
        timeframe: 'medium',
        reasoning: 'Failed to parse AI response',
        riskFactors: ['Parse error'],
        stopLoss: 0.05,
        takeProfit: 0.15,
      };
    }
  }

  /**
   * @description Generates a summary report of recent activities
   * @param {Array} recentTrades - Array of recent trade decisions
   * @returns {string} Summary report
   */
  async generateSummaryReport(recentTrades) {
    try {
      const prompt = `Summarize the following recent trading activities in a concise report for the user:

${JSON.stringify(recentTrades, null, 2)}

Provide:
1. Overall performance summary
2. Key patterns or insights
3. Recommendations for the user
4. Any concerns or risks to be aware of

Keep it concise but informative.`;

      const message = await this.anthropic.messages.create({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 1000,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
      });

      return message.content[0].text;
    } catch(err) {
      log('error', 'Error generating summary:', err);
      return 'Unable to generate summary report';
    }
  }
}

module.exports = DecisionEngine;
