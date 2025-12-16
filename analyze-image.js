exports.handler = async function (event, context) {
    if (event.httpMethod !== 'POST') {
        return { statusCode: 405, body: 'Method Not Allowed' };
    }

    const API_KEY = process.env.GEMINI_API_KEY;

    if (!API_KEY) {
        return {
            statusCode: 500,
            body: JSON.stringify({ error: 'Server configuration error: API Key missing' })
        };
    }

    try {
        const body = JSON.parse(event.body);
        const { image, mimeType } = body;

        if (!image) {
            return {
                statusCode: 400,
                body: JSON.stringify({ error: 'Missing image data' })
            };
        }

        const prompt = `
            Act as an image forensics expert. Analyze this image for specific artifacts like asymmetrical pupils, unnatural lighting, or strange textures that indicate AI generation. 
            
            Reply ONLY with a raw JSON object (no markdown formatting).
            Language: Traditional Chinese (繁體中文).

            Expected JSON Format:
            {
                "is_fake": boolean, 
                "confidence": number (integer between 0-100), 
                "reason": string (in Traditional Chinese)
            }

            Example:
            {
                "is_fake": true,
                "confidence": 85,
                "reason": "瞳孔反射不自然，且背景紋理呈現典型的 AI 偽影。"
            }
        `;

        // 1. Try standard models first (Fastest path)
        // Prioritize Pro for better reasoning, then Flash for backup
        const primaryModels = ['gemini-1.5-pro', 'gemini-1.5-pro-001', 'gemini-1.5-flash', 'gemini-1.5-flash-001'];
        let successfulResponse = null;
        let errors = [];

        // Helper function for sending request
        const generateContent = async (modelName) => {
            return await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${API_KEY}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{
                        parts: [
                            { text: prompt },
                            {
                                inline_data: {
                                    mime_type: mimeType || "image/jpeg",
                                    data: image
                                }
                            }
                        ]
                    }]
                })
            });
        };

        // Try primary models
        for (const model of primaryModels) {
            try {
                // console.log(`Attempting model: ${model}`); 
                const response = await generateContent(model);
                if (response.ok) {
                    successfulResponse = response;
                    break;
                } else {
                    const errorIdx = await response.json();
                    errors.push(`${model}: ${errorIdx.error?.message || response.statusText}`);
                }
            } catch (e) { errors.push(`${model}: ${e.message}`); }
        }

        // 2. If all primary failed, perform Dynamic Model Discovery (Diagnostic path)
        if (!successfulResponse) {
            console.log("Primary models failed. Listing available models...");
            try {
                const listResp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${API_KEY}`);
                if (listResp.ok) {
                    const listData = await listResp.json();

                    // Filter for Gemini models that likely support generation
                    const availableModels = (listData.models || [])
                        .filter(m => m.name.includes('gemini') && m.supportedGenerationMethods.includes('generateContent'))
                        .map(m => m.name.replace('models/', '')); // Remove prefix

                    // Try found models that weren't already tested
                    for (const model of availableModels) {
                        if (primaryModels.includes(model)) continue; // Skip already tried

                        // console.log(`Trying discovered model: ${model}`);
                        try {
                            const response = await generateContent(model);
                            if (response.ok) {
                                successfulResponse = response;
                                break;
                            }
                        } catch (e) { /* ignore */ }
                    }

                    if (!successfulResponse) {
                        // If still failing, return the list of available models to the user for debugging
                        throw new Error(`Auto-discovery failed. Available models for your key: ${availableModels.join(', ')}`);
                    }
                } else {
                    throw new Error(`ListModels failed (${listResp.status}). Check API Key permissions.`);
                }
            } catch (discoveryError) {
                throw new Error(`Diagnosis failed: ${discoveryError.message}. Previous errors: ${errors.join('|')}`);
            }
        }

        if (!successfulResponse) {
            throw new Error('All attempts failed.');
        }

        const data = await successfulResponse.json();

        if (!data.candidates || data.candidates.length === 0) {
            throw new Error('No candidates returned from AI');
        }

        const rawText = data.candidates[0].content.parts[0].text;
        // Clean up markdown code blocks if present (standard Gemini behavior)
        let jsonString = rawText.replace(/```json/g, '').replace(/```/g, '').trim();

        // Sometimes models return plain text before/after JSON, ensure we find the brace
        const firstBrace = jsonString.indexOf('{');
        const lastBrace = jsonString.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace !== -1) {
            jsonString = jsonString.substring(firstBrace, lastBrace + 1);
        }

        const parsedResult = JSON.parse(jsonString);

        // Adapter: Map new simple format to existing frontend schema
        const isFake = parsedResult.is_fake;
        let score = parsedResult.confidence || 0;

        // "Confidence" is how sure the AI is of its verdict.
        // We need "riskScore" (0-100) which represents the likelihood of being AI.
        // If Model says FAKE with 90% confidence -> Risk = 90
        // If Model says REAL with 90% confidence -> Risk = 10 (100 - 90)
        // If Model says REAL with 50% confidence -> Risk = 50

        if (!isFake) {
            score = Math.max(0, 100 - score);
        }

        const frontendResponse = {
            isSafe: !isFake,
            riskScore: score,
            riskLevel: score > 70 ? "高風險" : (score > 40 ? "中風險" : "低風險"),
            summary: parsedResult.reason || "AI 未提供詳細原因",
            faceAnalysis: isFake ? "檢測到異常特徵 (詳見摘要)" : "特徵自然",
            lightingAnalysis: "詳見分析摘要",
            artifactAnalysis: "詳見分析摘要"
        };

        return {
            statusCode: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(frontendResponse)
        };

    } catch (error) {
        console.error('Function Error:', error);
        return {
            statusCode: 500,
            body: JSON.stringify({ error: error.message || 'Internal Server Error' })
        };
    }
};
