import http from 'node:http';

function sendChunk(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

const server = http.createServer((request, response) => {
  if (request.method !== 'POST' || !request.url?.includes('/chat/completions')) {
    response.writeHead(404).end();
    return;
  }

  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    let payload = {};
    try {
      payload = JSON.parse(body || '{}');
    } catch {
      /* ignore */
    }
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const hasToolResult = messages.some((message) => message.role === 'tool');
    const userText = [...messages].reverse().find((message) => message.role === 'user')?.content || '';

    if (payload.stream === false) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'mock',
          choices: [{ index: 0, message: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
      );
      return;
    }

    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    if (!hasToolResult) {
      const command = userText.includes('写文件')
        ? 'rm -rf /tmp/mock-test'
        : userText.includes('重启 nginx')
          ? 'systemctl restart nginx'
          : userText.includes('nginx')
            ? 'systemctl status nginx --no-pager -l'
            : 'uptime';
      sendChunk(response, { choices: [{ delta: { role: 'assistant', content: '我先执行一条命令确认现状。' } }] });
      sendChunk(response, {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_mock_1',
                  type: 'function',
                  function: { name: 'ssh_run', arguments: JSON.stringify({ command, purpose: 'mock 测试' }) },
                },
              ],
            },
          },
        ],
      });
      sendChunk(response, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      sendChunk(response, { usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } });
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }

    if (/长循环测试|longloop/i.test(userText)) {
      const toolCount = messages.filter((message) => message.role === 'tool').length;
      const commands = ['uptime', 'date', 'whoami', 'uname -a'];
      const command = commands[toolCount % commands.length];
      sendChunk(response, { choices: [{ delta: { role: 'assistant', content: '继续检查。' } }] });
      sendChunk(response, {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_mock_longloop_' + Date.now(),
                  type: 'function',
                  function: { name: 'ssh_run', arguments: JSON.stringify({ command, purpose: '长循环测试' }) },
                },
              ],
            },
          },
        ],
      });
      sendChunk(response, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      sendChunk(response, { usage: { prompt_tokens: 160, completion_tokens: 40, total_tokens: 200 } });
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }

    if (/交替测试|alternate/i.test(userText)) {
      const toolCount = messages.filter((message) => message.role === 'tool').length;
      const command = toolCount % 2 === 0 ? 'uptime' : 'date';
      sendChunk(response, { choices: [{ delta: { role: 'assistant', content: '我再换一个角度确认。' } }] });
      sendChunk(response, {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_mock_alternate_' + Date.now(),
                  type: 'function',
                  function: { name: 'ssh_run', arguments: JSON.stringify({ command, purpose: '交替测试' }) },
                },
              ],
            },
          },
        ],
      });
      sendChunk(response, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      sendChunk(response, { usage: { prompt_tokens: 160, completion_tokens: 40, total_tokens: 200 } });
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }

    if (/重复测试|repeat/i.test(userText)) {
      sendChunk(response, { choices: [{ delta: { role: 'assistant', content: '我再确认一下。' } }] });
      sendChunk(response, {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_mock_repeat_' + Date.now(),
                  type: 'function',
                  function: { name: 'ssh_run', arguments: JSON.stringify({ command: 'uptime', purpose: '重复测试' }) },
                },
              ],
            },
          },
        ],
      });
      sendChunk(response, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      sendChunk(response, { usage: { prompt_tokens: 160, completion_tokens: 40, total_tokens: 200 } });
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }

    const toolMessage = [...messages].reverse().find((message) => message.role === 'tool')?.content || '';
    if (/卡住测试|hang/i.test(userText)) {
      sendChunk(response, { choices: [{ delta: { role: 'assistant', content: '正在分析中' } }] });
      // Deliberately keep the stream open to test the Stop button.
      return;
    }
    const markdownAnswer = [
      '### 负载检查',
      '',
      '**结论：系统负载正常。**',
      '',
      '关键命令：',
      '',
      '```bash',
      'uptime',
      '```',
      '',
      '行内命令：`uptime` 可以快速确认。',
    ].join('\n');
    const final = toolMessage.includes('策略拒绝')
      ? '结论：命令被只读策略拒绝，说明当前模式无法执行写操作。请切换到读写模式后再试。'
      : toolMessage.includes('systemctl restart nginx')
        ? '结论：nginx 已重启，服务状态正常。'
        : toolMessage.includes('exit_code: 3')
          ? '结论：nginx 处于 failed 状态，需要查看 journalctl 进一步定位。'
          : /markdown|格式测试/i.test(userText)
            ? markdownAnswer
            : '结论：系统负载正常（0.08 / 0.11 / 0.09），没有异常。';
    for (const char of final) {
      sendChunk(response, { choices: [{ delta: { content: char } }] });
    }
    sendChunk(response, { choices: [{ delta: {}, finish_reason: 'stop' }] });
    sendChunk(response, { usage: { prompt_tokens: 160, completion_tokens: 40, total_tokens: 200 } });
    response.write('data: [DONE]\n\n');
    response.end();
  });
});

server.listen(4010, '127.0.0.1', () => {
  console.log('mock llm on http://127.0.0.1:4010/v1');
});
