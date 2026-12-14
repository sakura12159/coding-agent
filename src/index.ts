import process from "node:process";
import readline from "node:readline/promises";

import { type BaseMessageLike } from "@langchain/core/messages";
import { type RunnableConfig } from "@langchain/core/runnables";

import { getTools, executeTool } from "./tools.js";
import { initChatModel } from "langchain";

process.loadEnvFile("../.env");
const apiKey = process.env.MINICLAUDE_API_KEY as string;

const config: RunnableConfig = {
    configurable: {
        "model": "deepseek-flash"
    },
    metadata: {
        userId: "zxy"
    }
};

const model: string = "deepseek-flash";
const modelProvider: string = "deepseek";
const thinking: boolean = true;

const chatModel = await initChatModel(
    model,
    {
        modelProvider,
        apiKey: apiKey,
        modelKwargs: {
            thinking: { type: thinking ? "enabled" : "disabled" }
        }
    }
);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

// main loop
const SYSTEM_PROMPT = "You are a helpful AI assistant.";
const messages = [{ role: "assistant", content: SYSTEM_PROMPT }];
const readFileState = new Map<string, any>();

const chat = async (query: string, messages: BaseMessageLike[]): Promise<void> => {
    messages.push({ role: "user", content: query })

    while (true) {        
        const response = await chatModel.invoke(messages, { tools: getTools(), configurable: config });
        console.log(response)
        break;

        const toolCalling = response.tool_calls?.length !== 0;
        const message = {
                role: "ai",
                content: response.content,
                ...(thinking ? { reasoning_content: response.additional_kwargs.reasoning_content } : {}),
                ...(toolCalling ? { tool_calls: response.tool_calls } : {})
            }
        messages.push(message);
        if (response.additional_kwargs.reasoning_content) console.log(`    Reasoning: ${response.additional_kwargs.reasoning_content}`);
        if (response.content) console.log(`Response: ${response.content}`);

        if (!toolCalling) {
            console.log("\n------------------------------------------------\n");
            return;
        }
        for (const tool_call of response.tool_calls!) {
            console.log(`    Function calling -> ${tool_call.name}(${JSON.stringify(tool_call.args)})`);
            const tool_result = await executeTool(tool_call.name, tool_call.args, readFileState);
            messages.push({ role: "tool", tool_call_id: tool_call.id, "content": tool_result});
        }
    }
}

while (true) {
    const query = await rl.question("Input: ");
    if (query === "q") break;

    await chat(query, messages);
}

rl.close();
