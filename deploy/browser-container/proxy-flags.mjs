// The flags that put Chrome's network behind the egress sidecar. `--proxy-server` alone is not enough: Chrome sends loopback (`localhost`, `127.0.0.1`, `[::1]`) straight out whatever the proxy
// is, as an implicit bypass, so a page, or a redirect that a file fetch follows (`Network.loadNetworkResource`, which tells nothing about it), could reach this container's own loopback: Chrome's debugging
// port, which has no authentication. `<-loopback>` removes that bypass, so a loopback address goes to the proxy too, and the proxy refuses it (`egress-proxy.mjs`: loopback is never a public address).
// Chrome's own debugging connections are not requests of its network stack and are not affected.
export const proxyFlags = (proxyServer) => (proxyServer ? [`--proxy-server=${proxyServer}`, "--proxy-bypass-list=<-loopback>"] : []);
