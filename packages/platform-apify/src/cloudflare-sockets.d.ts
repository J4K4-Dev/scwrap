import type { TcpSocket } from "./socket-http.js";

export declare const connect: (
  address: { readonly hostname: string; readonly port: number },
  options: { readonly secureTransport: "starttls" }
) => TcpSocket;
