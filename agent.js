import OpenAI from "openai";
import { SYSTEM_PROMPT } from "./system_prompt.js";
import * as readline from "readline";
import cloneWebsitePage from "./cloneWebsitePage.js";
import dotenv from "dotenv";
dotenv.config();


const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const TOOL_MAP = {
  cloneWebsitePage: cloneWebsitePage,
};

const r1 = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

async function main() {
  // Start with system prompt
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
  ];

  // Get user input
  const userInput = await new Promise((resolve) =>
    r1.question("👤 You: ", resolve)
  );

  messages.push({ role: "user", content: userInput });

  while (true) {
    // Send messages to OpenAI
    const response = await openai.chat.completions.create({
      model: "gpt-4.1-mini",
      messages: messages,
    });

    const rawContent = response.choices[0].message.content;
    const parsedContent = JSON.parse(rawContent);

    // Save assistant reply
    messages.push({
      role: "assistant",
      content: JSON.stringify(parsedContent),
    });

    // Handle steps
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

      // Check if tool exists
      if (!TOOL_MAP[toolToCall]) {
        messages.push({
          role: "developer",
          content: `🚫 Tool ${toolToCall} is not available`,
        });
        continue;
      }

      // Run tool and capture output
      const responseFromTool = await TOOL_MAP[toolToCall](parsedContent.input);
      console.log(
        `🛠️: ${toolToCall}(${parsedContent.input}) = `,
        responseFromTool
      );

      // Send observation back
      messages.push({
        role: "developer",
        content: JSON.stringify({ step: "OBSERVE", content: responseFromTool }),
      });
      continue;
    }

    if (parsedContent.step === "OUTPUT") {
      console.log(`🤖`, parsedContent.content);
      break;
    }
  }
}

main();
