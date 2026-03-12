module.exports = {
  apps: [
    {
      name: 'nadac-intelligence',
      script: 'serve.mjs',
      cwd: 'C:/Users/Brittany/Desktop/NADAC Intelligence',
      interpreter: 'node',
      // Restart automatically if the process crashes
      autorestart: true,
      // Wait 3 seconds before restarting after a crash
      restart_delay: 3000,
      // Maximum memory before pm2 restarts the process (safety valve)
      max_memory_restart: '512M',
      // Keep logs
      out_file: 'C:/Users/Brittany/Desktop/NADAC Intelligence/logs/server-out.log',
      error_file: 'C:/Users/Brittany/Desktop/NADAC Intelligence/logs/server-err.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      // Merge stdout and stderr into one log
      merge_logs: true,
    },
  ],
};
