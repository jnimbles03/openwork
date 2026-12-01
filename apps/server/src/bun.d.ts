declare const Bun: {
  serve: (options: {
    hostname: string;
    port: number;
    tls?: { cert: string; key: string };
    fetch: (request: Request) => Response | Promise<Response>;
  }) => {
    port: number;
    stop: (closeActiveConnections?: boolean) => void | Promise<void>;
  };
};
