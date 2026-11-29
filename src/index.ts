import process from 'node:process';
import readline from 'node:readline/promises';

import { type BaseMessageLike } from '@langchain/core/messages';
import { ChatDeepSeek } from '@langchain/deepseek';
import { type RunnableConfig } from '@langchain/core/runnables';

import { getTools, executeTool } from './tools.js';

process.loadEnvFile('../.env');
const apiKey = process.env.DEEPSEEK_API_KEY as string;

const config: RunnableConfig = {
    configurable: {
        'model': 'deepseek-flash'
    },
    metadata: {
        userId: 'zxy'
    }
};

const model = new ChatDeepSeek(
    {
        model: 'deepseek-flash',
        apiKey: apiKey,
        modelKwargs: {'thinking': {'type': 'disabled'}}
    }
);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

// main loop
const SYSTEM_PROMPT = 'You are a helpful assistant.';
const messages = [{ role: 'assistant', content: SYSTEM_PROMPT }];
const readFileState = new Map<string, any>();

const chat = async (query: string, messages: BaseMessageLike[]): Promise<void> => {
    messages.push({ role: 'user', content: query })

    while (true) {        
        const response = await model.invoke(messages, { tools: getTools(), configurable: config });
        messages.push(response);

        if (response.tool_calls?.length === 0) return;

        if (response.content) console.log(`    Considering: ${response.content}`);
        for (const tool_call of response.tool_calls!) {
            console.log(`    Function calling -> ${tool_call.name}(${JSON.stringify(tool_call.args)})\n`);
            const tool_result = await executeTool(tool_call.name, tool_call.args, readFileState);
            messages.push({ role: 'tool', tool_call_id: tool_call.id, 'content': tool_result});
        }
    }
}

while (true) {
    const query = await rl.question('Input: ');
    if (query === 'q') break;

    await chat(query, messages);
    console.log('Output: ' + messages.at(-1)?.content + '\n');
}

rl.close();
