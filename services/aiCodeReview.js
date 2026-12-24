/*
 * Google retires model IDs on a published schedule. This used to be a literal
 * inside the request URL, `gemini-1.5-flash-latest`, which Google no longer
 * lists; moving off it took a release. GEMINI_MODEL moves the deployment to a
 * newer model from the host's dashboard instead.
 */
const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';
const OPENAI_MODEL = 'gpt-4o-mini';

/*
 * How hard the model thinks before it answers. Left alone, the default model
 * thinks at "medium", and all of that is time the interviewer waits. On the
 * live site reviews were running past the forty-five seconds they are given;
 * why was not established, and this is the part of the wait that can be
 * taken out without knowing. A review is reading code and listing what is
 * wrong with it, which does not need more than "low".
 *
 * GEMINI_THINKING_LEVEL changes it (minimal, low, medium, high, xhigh; which
 * of those a model takes is the model's to say). `off` leaves the setting out
 * of the request, for a model from before Gemini 3: those refuse a request
 * that has it.
 */
const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const DEFAULT_THINKING_LEVEL = 'low';

/** The setting as the API spells it, or null to leave it out. */
function thinkingLevelFrom(stated) {
  const level = (stated ?? DEFAULT_THINKING_LEVEL).trim().toLowerCase();
  if (level === 'off') return null;
  return (THINKING_LEVELS.includes(level) ? level : DEFAULT_THINKING_LEVEL).toUpperCase();
}

/** How many problems a review lists at most. The reply is as long as the list, and is waited for. */
const MAX_ISSUES = 12;

/**
 * How long a provider is given to answer one review. An answer that never
 * comes would otherwise hold the interviewer's request, and a connection
 * here, for as long as the provider liked.
 */
const REVIEW_TIMEOUT_MS = 45 * 1000;

/**
 * An error that says what kind it is, for whoever has to tell a person:
 * 'disabled', 'rate-limited', 'provider-busy', 'provider-down', 'provider' or
 * 'unreadable'.
 */
const failure = (message, code) => Object.assign(new Error(message), { code });

/**
 * A provider's refusal. Out of allowance and trouble at the provider's end
 * are told apart from the rest, because waiting fixes those and does not fix
 * a wrong key or a model that is no longer served.
 */
const refused = (provider, response, body) => {
  let code = 'provider';
  if (response.status === 429) code = 'provider-busy';
  else if (response.status >= 500) code = 'provider-down';
  return failure(`${provider} API error: ${body?.error?.message || response.statusText}`, code);
};

// What a model says a review is, is not what it sends every time. Each part
// is checked for being what the page will treat it as: text put where a list
// is expected, or an object where text is, took the whole page down.
const isText = (value) => typeof value === 'string';
const text = (value, otherwise) => (isText(value) && value.trim() ? value : otherwise);
const number = (value, otherwise) => (Number.isFinite(value) ? value : otherwise);
const list = (value) => (Array.isArray(value) ? value : []);

class AICodeReviewService {
  constructor() {
    this.openaiApiKey = process.env.OPENAI_API_KEY;
    this.geminiApiKey = process.env.GEMINI_API_KEY;
    this.geminiModel = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
    this.geminiThinkingLevel = thinkingLevelFrom(process.env.GEMINI_THINKING_LEVEL);
    this.aiProvider = process.env.AI_PROVIDER || 'gemini'; // Default to free Gemini
    
    this.isEnabled = !!(this.openaiApiKey || this.geminiApiKey);
    this.reviewCache = new Map();
    this.maxCacheSize = 1000;
    this.rateLimitTracker = new Map();
    // cache key -> a review being made. Asked for again before it is back,
    // it is the same review: the panel closed and opened again used to be
    // a second call to the provider for the same code.
    this.underWay = new Map();
  }

  // Initialize the AI service
  initialize() {
    console.log('🔍 Checking AI service configuration...');
    console.log('  - GEMINI_API_KEY:', this.geminiApiKey ? 'Set' : 'Not set');
    console.log('  - OPENAI_API_KEY:', this.openaiApiKey ? 'Set' : 'Not set');
    console.log('  - AI_PROVIDER:', this.aiProvider);
    
    if (!this.isEnabled) {
      console.log('⚠️ AI Code Review service disabled - No API key provided (OPENAI_API_KEY or GEMINI_API_KEY)');
      return;
    }
    
    if (this.aiProvider === 'gemini' && this.geminiApiKey) {
      console.log('✅ AI Code Review service initialized with Gemini API (FREE)');
    } else if (this.aiProvider === 'openai' && this.openaiApiKey) {
      console.log('✅ AI Code Review service initialized with OpenAI API (PAID)');
    } else {
      // Auto-detect available provider
      if (this.geminiApiKey) {
        this.aiProvider = 'gemini';
        console.log('✅ AI Code Review service initialized with Gemini API (FREE) - auto-detected');
      } else if (this.openaiApiKey) {
        this.aiProvider = 'openai';
        console.log('✅ AI Code Review service initialized with OpenAI API (PAID) - auto-detected');
      }
    }
  }

  // Analyze code with AI
  async analyzeCode(code, language = 'javascript', options = {}) {
    if (!this.isEnabled) {
      throw failure('AI Code Review service is not enabled', 'disabled');
    }

    // What has been answered, or is being, costs nothing, and so comes out
    // of nobody's allowance.
    const cacheKey = this.generateCacheKey(code, language, options);
    if (this.reviewCache.has(cacheKey)) return this.reviewCache.get(cacheKey);
    if (this.underWay.has(cacheKey)) return this.underWay.get(cacheKey);

    // Nothing is waited for between looking and setting: two askers a moment
    // apart would otherwise both find nothing under way, and both be paid for.
    this.checkRateLimit(options.userId);
    const making = this.review(code, language, options)
      .then((analysis) => {
        this.cacheResult(cacheKey, analysis);
        return analysis;
      })
      .finally(() => this.underWay.delete(cacheKey));
    this.underWay.set(cacheKey, making);
    return making;
  }

  /** Ask the provider, and resolve with its reply as a review. */
  async review(code, language, options) {
    try {
      const prompt = this.buildAnalysisPrompt(code, language, options);
      const aiResponse = this.aiProvider === 'gemini' ? await this.callGeminiAPI(prompt) : await this.callOpenAI(prompt);
      const analysis = this.parseAIResponse(aiResponse, code, language);
      console.log('AI Code Analysis completed', {
        language,
        codeLength: code.length,
        issuesFound: analysis.issues.length
      });
      return analysis;
    } catch (error) {
      console.error('AI code analysis failed', error.message);
      throw error;
    }
  }

  // Build comprehensive analysis prompt
  buildAnalysisPrompt(code, language, options) {
    const analysisTypes = options.analysisTypes || [
      'bugs', 'security', 'performance', 'style', 'maintainability'
    ];

    const prompt = `
You are an expert code reviewer. Please analyze the following ${language} code and provide a comprehensive review.

ANALYSIS REQUIREMENTS:
${analysisTypes.map(type => `- ${type.toUpperCase()}: Check for ${type} issues`).join('\n')}

CODE TO REVIEW:
\`\`\`${language}
${code}
\`\`\`

Please provide your analysis in the following JSON format:
{
  "overall_score": 0-100,
  "summary": "Brief overview of code quality",
  "issues": [
    {
      "type": "bug|security|performance|style|maintainability",
      "severity": "critical|high|medium|low",
      "line": line_number,
      "column": column_number,
      "message": "Description of the issue",
      "suggestion": "How to fix it",
      "code_snippet": "relevant code snippet"
    }
  ],
  "positive_aspects": [
    "List of good practices found in the code"
  ],
  "recommendations": [
    "General recommendations for improvement"
  ],
  "complexity_analysis": {
    "cyclomatic_complexity": "estimate",
    "maintainability_index": "0-100",
    "technical_debt": "low|medium|high"
  }
}

List at most ${MAX_ISSUES} issues, the most serious first, each in a sentence or two.
Focus on providing actionable feedback that helps improve code quality.
`;

    return prompt;
  }

  // Call OpenAI API
  async callOpenAI(prompt) {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
      headers: {
        'Authorization': `Bearer ${this.openaiApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [
          {
            role: 'system',
            content: 'You are an expert code reviewer with deep knowledge of software engineering best practices, security vulnerabilities, and performance optimization.'
          },
          {
            role: 'user',
            content: prompt
          }
        ],
        temperature: 0.1, // Low temperature for consistent analysis
        max_tokens: 2000,
        response_format: { type: 'json_object' }
      })
    });

    if (!response.ok) {
      throw refused('OpenAI', response, await response.json().catch(() => null));
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content;
    if (!isText(content)) throw failure('OpenAI answered without a review', 'unreadable');
    return content;
  }

  // Call Google Gemini API (FREE)
  async callGeminiAPI(prompt) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.geminiModel)}:generateContent`;
    const asked = Date.now();
    const response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        // A header, not `?key=`: URLs are what proxies and error reports keep.
        'x-goog-api-key': this.geminiApiKey,
      },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: prompt
          }]
        }],
        // No temperature, topK or topP: Google deprecated all three from
        // Gemini 3.5 Flash onwards and asks for them to be left out.
        generationConfig: {
          responseMimeType: 'application/json',
          // Thinking is counted as output, so the limit has to leave room for
          // it as well as for the JSON. The old 2048 predates thinking models.
          maxOutputTokens: 8192,
          ...(this.geminiThinkingLevel ? { thinkingConfig: { thinkingLevel: this.geminiThinkingLevel } } : {}),
        }
      })
    }).catch((error) => {
      // Said here because the route only says "too long": how long was waited,
      // and for which model, is what the next person to look will want.
      console.error(`Gemini (${this.geminiModel}) gave no answer in ${Date.now() - asked} ms: ${error.name}`);
      throw error;
    });

    if (!response.ok) {
      throw refused('Gemini', response, await response.json().catch(() => null));
    }

    const data = await response.json();
    const parts = data.candidates?.[0]?.content?.parts;
    // Numbers only, and they are the whole story of a slow review: how long,
    // how much of it was thinking, and whether it ran out of room.
    const used = data.usageMetadata ?? {};
    console.log(
      `Gemini (${this.geminiModel}) answered in ${Date.now() - asked} ms: ` +
        `${used.thoughtsTokenCount ?? 0} tokens of thinking, ${used.candidatesTokenCount ?? 0} of answer, ` +
        `finished ${data.candidates?.[0]?.finishReason ?? 'without saying why'}`
    );

    if (!Array.isArray(parts)) {
      // Nothing to read: stopped by its safety filter, or out of room to answer in.
      throw failure('Gemini answered without a review', 'unreadable');
    }

    return parts
      .filter((part) => !part.thought && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }

  /**
   * The model's reply as a review, or an error when it is not one.
   *
   * A reply that could not be read used to come back as a review all the
   * same: "Score: 50/100", one thing done well and no issues, none of it
   * from the model. An interviewer had no way to tell that from a review.
   */
  parseAIResponse(aiResponse, originalCode, language) {
    // Both providers are asked for JSON and nothing else. When one wraps it
    // in a code fence anyway, or says a word first, what is between the
    // outermost braces is tried instead.
    let analysis = null;
    for (const attempt of [() => String(aiResponse), () => String(aiResponse).match(/\{[\s\S]*\}/)?.[0] ?? '']) {
      try {
        analysis = JSON.parse(attempt());
        break;
      } catch {
        // Told below, with what there was of it.
      }
    }
    if (analysis === null || typeof analysis !== 'object' || Array.isArray(analysis)) {
      // How much came, not what: a reply quotes the code it was sent.
      console.error(`AI review reply was not a review (${String(aiResponse).length} characters)`);
      throw failure('The review could not be read', 'unreadable');
    }

    const complexity = analysis.complexity_analysis ?? {};
    return {
      overall_score: Math.max(0, Math.min(100, number(analysis.overall_score, 0))),
      summary: text(analysis.summary, 'No summary provided'),
      issues: list(analysis.issues)
        .filter((issue) => issue !== null && typeof issue === 'object')
        .map((issue) => ({
          id: this.generateIssueId(),
          type: text(issue.type, 'general'),
          severity: text(issue.severity, 'medium'),
          line: Math.max(1, number(issue.line, 1)),
          column: Math.max(0, number(issue.column, 0)),
          message: text(issue.message, 'No message provided'),
          suggestion: text(issue.suggestion, 'No suggestion provided'),
          code_snippet: text(issue.code_snippet, ''),
          timestamp: new Date().toISOString()
        })),
      positive_aspects: list(analysis.positive_aspects).filter(isText),
      recommendations: list(analysis.recommendations).filter(isText),
      complexity_analysis: {
        cyclomatic_complexity: text(complexity.cyclomatic_complexity, number(complexity.cyclomatic_complexity, 'unknown')),
        maintainability_index: number(complexity.maintainability_index, 0),
        technical_debt: text(complexity.technical_debt, 'unknown')
      },
      metadata: {
        language,
        analyzed_at: new Date().toISOString(),
        code_length: originalCode.length,
        line_count: originalCode.split('\n').length
      }
    };
  }

  // Generate unique issue ID
  generateIssueId() {
    return `issue_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  // Cache management
  generateCacheKey(code, language, options) {
    const crypto = require('crypto');
    const key = `${code}_${language}_${JSON.stringify(options.analysisTypes || [])}`;
    return crypto.createHash('md5').update(key).digest('hex');
  }

  cacheResult(key, result) {
    // Implement LRU cache behavior
    if (this.reviewCache.size >= this.maxCacheSize) {
      const firstKey = this.reviewCache.keys().next().value;
      this.reviewCache.delete(firstKey);
    }
    
    this.reviewCache.set(key, result);
  }

  // Rate limiting
  checkRateLimit(userId) {
    const now = Date.now();
    const windowMs = 60 * 1000; // 1 minute window
    
    // More generous limits for free Gemini API
    const maxRequests = this.aiProvider === 'gemini' ? 15 : 10;
    
    if (!this.rateLimitTracker.has(userId)) {
      this.rateLimitTracker.set(userId, []);
    }
    
    const userRequests = this.rateLimitTracker.get(userId);
    const recentRequests = userRequests.filter(time => now - time < windowMs);
    
    if (recentRequests.length >= maxRequests) {
      const provider = this.aiProvider === 'gemini' ? 'Gemini (FREE)' : 'OpenAI';
      throw failure(`Rate limit exceeded for ${provider}. Please wait before requesting another review.`, 'rate-limited');
    }
    
    recentRequests.push(now);
    this.rateLimitTracker.set(userId, recentRequests);
  }

  // Get service metrics
  getMetrics() {
    return {
      isEnabled: this.isEnabled,
      provider: this.aiProvider,
      model: this.aiProvider === 'gemini' ? this.geminiModel : OPENAI_MODEL,
      isFree: this.aiProvider === 'gemini',
      cacheSize: this.reviewCache.size,
      rateLimitTrackers: this.rateLimitTracker.size,
      totalRequests: Array.from(this.rateLimitTracker.values())
        .reduce((sum, requests) => sum + requests.length, 0)
    };
  }

  // Cleanup old cache entries
  cleanup() {
    const now = Date.now();
    const maxAge = 60 * 60 * 1000; // 1 hour
    
    // Clean up rate limit tracker
    for (const [userId, requests] of this.rateLimitTracker.entries()) {
      const recentRequests = requests.filter(time => now - time < maxAge);
      if (recentRequests.length === 0) {
        this.rateLimitTracker.delete(userId);
      } else {
        this.rateLimitTracker.set(userId, recentRequests);
      }
    }
  }
}

module.exports = new AICodeReviewService(); 