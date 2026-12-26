const u = process.cpuUsage(); (globalThis as any).__boot = { cpu: (u.user + u.system) / 1000, wall: performance.now() };
