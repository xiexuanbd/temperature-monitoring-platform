import { connect } from "node:net";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

export const privileged = definePrivilegedContracts({
  modbusRead: {
    request: z.object({
      ip: z.string().min(1),
      port: z.number().int().min(1).max(65535),
      unitId: z.number().int().min(0).max(255),
      functionCode: z.number().int(),
      address: z.number().int().min(0).max(65535),
      quantity: z.number().int().min(1).max(125),
      timeoutMs: z.number().int().min(200).max(30000),
    }),
    response: z.object({
      ok: z.boolean(),
      registers: z.array(z.number()),
      error: z.string(),
      elapsedMs: z.number(),
    }),
    capabilities: ["network.tcp"],
    timeoutMs: 35000,
  },
});

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  modbusRead(args) {
    const started = Date.now();
    return new Promise((resolve) => {
      const done = (ok: boolean, registers: number[], error: string) =>
        resolve({ ok, registers, error, elapsedMs: Date.now() - started });
      if (args.functionCode !== 3 && args.functionCode !== 4) {
        done(false, [], `不支持的功能码 ${args.functionCode}，仅支持 03/04`);
        return;
      }
      const txId = Math.floor(Math.random() * 0xffff);
      const req = Buffer.alloc(12);
      req.writeUInt16BE(txId, 0);
      req.writeUInt16BE(0, 2); // protocol id
      req.writeUInt16BE(6, 4); // length
      req.writeUInt8(args.unitId, 6);
      req.writeUInt8(args.functionCode, 7);
      req.writeUInt16BE(args.address, 8);
      req.writeUInt16BE(args.quantity, 10);

      const socket = connect({ host: args.ip, port: args.port });
      let buf = Buffer.alloc(0);
      let settled = false;
      const finish = (ok: boolean, regs: number[], err: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        done(ok, regs, err);
      };
      socket.setTimeout(args.timeoutMs);
      socket.on("timeout", () =>
        finish(false, [], `连接/读取超时（${args.timeoutMs}ms）`),
      );
      socket.on("error", (e) => finish(false, [], `TCP 错误：${e.message}`));
      socket.on("connect", () => socket.write(req));
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length < 9) return;
        const length = buf.readUInt16BE(4);
        if (buf.length < 6 + length) return;
        const fc = buf.readUInt8(7);
        if (fc & 0x80) {
          const code = buf.length > 8 ? buf.readUInt8(8) : 0;
          finish(false, [], `Modbus 异常响应，异常码 ${code}`);
          return;
        }
        const byteCount = buf.readUInt8(8);
        const regs: number[] = [];
        for (let i = 0; i + 1 < byteCount && 9 + i + 1 < buf.length; i += 2) {
          regs.push(buf.readUInt16BE(9 + i));
        }
        finish(true, regs, "");
      });
      socket.on("close", () => {
        if (!settled) finish(false, [], "连接被对方关闭，未收到完整响应");
      });
    });
  },
});
