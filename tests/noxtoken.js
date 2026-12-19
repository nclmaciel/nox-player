/**
 * Token de sessao para os testes de integracao.
 *
 * O servidor so atende /api/* com o header X-Nox-Token (ou o cookie de
 * sessao que o index.html entrega ao navegador). Os testes sobem o servidor
 * com NOX_TOKEN definido e anexam o mesmo token em cada fetch.
 */
export const NOX_TEST_TOKEN = 'nox-test-token-0123456789abcdef';

const originalFetch = globalThis.fetch;

/** Faz o fetch global dos testes anexar o token automaticamente. */
export function installAuthFetch() {
  globalThis.fetch = (url, options = {}) => originalFetch(url, {
    ...options,
    headers: { 'X-Nox-Token': NOX_TEST_TOKEN, ...(options.headers || {}) },
  });
}
