const express = require('express');
const authenticate = require('../middleware/authenticate');

const router = express.Router();

function generateMockReview(code, language) {
  const lang = (language || 'javascript').toLowerCase();
  const issues = [];
  const strengths = [];

  let score = 8;
  let complexity = 'O(1) time, O(1) space';

  const loopRegexes = {
    javascript: /\b(for|while)\b/g,
    typescript: /\b(for|while)\b/g,
    python: /\b(for|while)\b/g,
    java: /\b(for|while)\b/g,
    cpp: /\b(for|while)\b/g,
    go: /\b(for|range)\b/g,
  };

  const codeLines = code.split('\n');
  let loopCount = 0;
  for (const line of codeLines) {
    if (loopRegexes[lang] && loopRegexes[lang].test(line)) {
      loopCount++;
    }
  }

  if (loopCount === 1) {
    complexity = 'O(n) time, O(1) space';
  } else if (loopCount > 1) {
    complexity = 'O(n²) time, O(1) space';
    score -= 1;
    issues.push({
      type: 'performance',
      severity: 'minor',
      line: null,
      description: 'Multiple loops detected. Ensure nested loops do not cause performance bottlenecks with large datasets.',
      fix: 'Consider using a hash map or two-pointer technique to optimize this to O(n).'
    });
  }

  if (lang === 'javascript' || lang === 'typescript') {
    const logIndex = codeLines.findIndex(l => l.includes('console.log'));
    if (logIndex !== -1) {
      issues.push({
        type: 'style',
        severity: 'info',
        line: logIndex + 1,
        description: 'Production code should ideally not contain console.log statements.',
        fix: 'Remove console.log or use a dedicated logging framework.'
      });
    }
    const varIndex = codeLines.findIndex(l => l.includes('var '));
    if (varIndex !== -1) {
      score -= 1;
      issues.push({
        type: 'style',
        severity: 'minor',
        line: varIndex + 1,
        description: 'Modern JavaScript recommends "const" or "let" instead of "var".',
        fix: 'Replace "var" with "let" or "const".'
      });
    }
    const evalIndex = codeLines.findIndex(l => l.includes('eval('));
    if (evalIndex !== -1) {
      score -= 3;
      issues.push({
        type: 'security',
        severity: 'critical',
        line: evalIndex + 1,
        description: 'Using eval() presents severe security vulnerabilities and optimization issues.',
        fix: 'Refactor code to use bracket notation, JSON.parse(), or direct callbacks.'
      });
    }
    strengths.push('Clean asynchronous pattern implementation');
    strengths.push('Good adherence to modern ECMAScript standards');
  } else if (lang === 'cpp') {
    const nsIndex = codeLines.findIndex(l => l.includes('using namespace std;'));
    if (nsIndex !== -1) {
      issues.push({
        type: 'style',
        severity: 'minor',
        line: nsIndex + 1,
        description: 'Using namespace std; can result in symbol conflicts and namespace pollution.',
        fix: 'Prefix symbols with std:: instead, e.g. std::cout.'
      });
    }
    if (code.includes('cin') && !code.includes('sync_with_stdio')) {
      issues.push({
        type: 'performance',
        severity: 'info',
        line: null,
        description: 'Standard fast I/O optimizations are not enabled.',
        fix: 'Consider adding ios_base::sync_with_stdio(false); cin.tie(NULL); to main().'
      });
    }
    strengths.push('Efficient memory layouts and access patterns');
    strengths.push('Proper usage of the C++ Standard Template Library (STL)');
  } else if (lang === 'python') {
    const globalIndex = codeLines.findIndex(l => l.includes('global '));
    if (globalIndex !== -1) {
      score -= 1;
      issues.push({
        type: 'style',
        severity: 'minor',
        line: globalIndex + 1,
        description: 'Use of "global" variables can make code state hard to trace and test.',
        fix: 'Pass variables as function parameters or encapsulate in a state class.'
      });
    }
    strengths.push('Adheres well to PEP 8 readability formatting');
    strengths.push('Proper use of Python built-in expressions');
  } else if (lang === 'java') {
    const sysoutIndex = codeLines.findIndex(l => l.includes('System.out.print'));
    if (sysoutIndex !== -1) {
      issues.push({
        type: 'style',
        severity: 'info',
        line: sysoutIndex + 1,
        description: 'Using System.out directly for logging is discouraged in modern Java apps.',
        fix: 'Configure a standard logger like SLF4J or log4j.'
      });
    }
    strengths.push('Well-structured object-oriented design');
    strengths.push('Correct exception handling setup');
  } else {
    strengths.push('Appropriate separation of concerns');
    strengths.push('Logical function partitioning');
  }

  if (issues.length === 0) {
    strengths.push('Passed standard code structure checks');
  }

  let optimized_snippet = null;
  if ((lang === 'javascript' || lang === 'typescript') && code.includes('var ')) {
    optimized_snippet = code.replace(/\bvar\b/g, 'const');
  } else if (lang === 'cpp' && code.includes('using namespace std;')) {
    optimized_snippet = code.replace('using namespace std;', '// Prefix symbols with std:: instead of namespace std\n// std::cout << ...');
  }

  return {
    overall_score: Math.max(1, Math.min(10, score)),
    summary: `Code review processed via local analyzer. The code has high readability with standard structure.`,
    complexity,
    issues,
    strengths,
    optimized_snippet,
    demo: true
  };
}

// POST /api/ai/review
router.post('/review', authenticate, async (req, res) => {
  const { code, language, context } = req.body;

  if (!code || !code.trim()) {
    return res.status(400).json({ error: 'Code is required' });
  }

  if (code.length > 100_000) {
    return res.status(400).json({ error: 'Code too large for AI review (max 100KB)' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    // Fallback to high-quality local analysis for demo mode
    const review = generateMockReview(code, language);
    return res.json({ review, model: 'demo-fallback' });
  }

  const lang = language || 'code';

  const prompt = `You are an expert code reviewer for DevSync, a collaborative coding platform.

Analyze the following ${lang} code and provide a structured, detailed review:

\`\`\`${lang}
${code}
\`\`\`

${context ? `Additional context: ${context}` : ''}

Respond ONLY with a valid JSON object in this exact format (no markdown, no extra text):
{
  "overall_score": <integer 1-10>,
  "summary": "<1-2 sentence overall assessment>",
  "complexity": "<time complexity e.g. O(n log n) time, O(n) space>",
  "issues": [
    {
      "type": "<bug|performance|security|style|logic>",
      "severity": "<critical|major|minor|info>",
      "line": <line number as integer or null>,
      "description": "<clear description of the issue>",
      "fix": "<concrete suggestion to fix it>"
    }
  ],
  "strengths": ["<strength 1>", "<strength 2>"],
  "optimized_snippet": "<key optimized code snippet if applicable, else null>"
}`;

  try {
    // Try gemini-2.0-flash first, fallback to 1.5-flash
    const models = ['gemini-2.0-flash', 'gemini-1.5-flash'];
    let lastError = null;
    let review = null;

    for (const model of models) {
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.2,
                maxOutputTokens: 4096,
                responseMimeType: 'application/json',
              },
            }),
          }
        );

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          const msg = errData?.error?.message || `HTTP ${response.status}`;
          lastError = new Error(msg);

          // If it's a quota/key error, don't retry other models
          if (response.status === 400 || response.status === 403) break;
          continue;
        }

        const data = await response.json();
        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';

        // Try direct parse first (responseMimeType: application/json should give clean JSON)
        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          // Fallback: extract JSON block
          const match = rawText.match(/\{[\s\S]*\}/);
          if (!match) throw new Error('Could not extract JSON from AI response');
          parsed = JSON.parse(match[0]);
        }

        // Validate required fields
        if (typeof parsed.overall_score !== 'number') parsed.overall_score = 5;
        if (!parsed.summary) parsed.summary = 'Code review completed.';
        if (!Array.isArray(parsed.issues)) parsed.issues = [];
        if (!Array.isArray(parsed.strengths)) parsed.strengths = [];

        review = parsed;
        break;
      } catch (e) {
        lastError = e;
        continue;
      }
    }

    if (!review) throw lastError;

    return res.json({ review, model: 'gemini' });
  } catch (err) {
    console.error('AI review error:', err.message);

    // Provide user-friendly error messages
    let userMessage = 'AI review failed. Please try again.';
    if (err.message.includes('API_KEY_INVALID') || err.message.includes('403')) {
      userMessage = 'Invalid Gemini API key. Check your GEMINI_API_KEY in .env';
    } else if (err.message.includes('QUOTA') || err.message.includes('429')) {
      userMessage = 'Gemini API quota exceeded. Try again later.';
    } else if (err.message.includes('fetch')) {
      userMessage = 'Network error reaching Gemini API. Check your internet connection.';
    }

    return res.status(500).json({ error: userMessage, details: err.message });
  }
});

module.exports = router;
