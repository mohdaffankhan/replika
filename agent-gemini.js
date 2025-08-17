import { GoogleGenAI } from "@google/genai";
import { SYSTEM_PROMPT } from "./system_prompt.js";
import cloneWebsitePage from "./clonepage.js";
import * as readline from "readline";

const ai = new GoogleGenAI({
  apiKey:
    process.env.GEMINI_API_KEY,
});

const TOOL_MAP = {
  cloneWebsitePage: cloneWebsitePage,
};

const r1 = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

async function main() {
  const messages = [];

  const userInput = await new Promise((resolve) =>
    r1.question("👤 You: ", resolve)
  );

  messages.push({
    role: "user",
    parts: [{ text: userInput }],
  });
  while (true) {
    const response = await ai.models.generateContent({
      model: "gemini-2.0-flash",
      contents: messages,
      systemInstruction: SYSTEM_PROMPT,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: "object",
          properties: {
            step: { type: "string" },
            content: { type: "string" },
            tool_name: { type: "string" },
            input: { type: "string" },
          },
          required: ["step", "content"],
        },
      },
    });

    const rawContent = response.text;

    let parsedContent;
    try {
      parsedContent = JSON.parse(rawContent);
    } catch (err) {
      console.error("❌ Model did not return valid JSON:", rawContent);
      continue;
    }

    console.log(`🤖 Assistant: ${parsedContent.content}`);

    messages.push({
      role: "model",
      parts: [{ text: rawContent }],
    });

    if (parsedContent.step === "START") {
      console.log(`🔥`, parsedContent.content);
      continue;
    }

    if (parsedContent.step === "THINK") {
      console.log(`\t🧠`, parsedContent.content);
      continue;
    }

    if (parsedContent.step === "TOOL") {
      const toolToCall = parsedContent.tool_name;
      if (!TOOL_MAP[toolToCall]) {
        messages.push({
          role: "user",
          parts: [{ text: `🚫 Tool ${toolToCall} is not available` }],
        });
        continue;
      }

      const responseFromTool = await TOOL_MAP[toolToCall](parsedContent.input);
      console.log(
        `🛠️: ${toolToCall}(${parsedContent.input}) = `,
        responseFromTool
      );

      messages.push({
        role: "user",
        parts: [
          {
            text: JSON.stringify({
              step: "OBSERVE",
              content: responseFromTool,
            }),
          },
        ],
      });
      continue;
    }

    if (parsedContent.step === "OUTPUT") {
      console.log(`🤖`, parsedContent.content);
      r1.close();
      break;
    }
  }
}

main();

r1.on("close", () => {
  console.log("👋 Goodbye!");
  process.exit(0);
});
