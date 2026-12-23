/**
 * TEST ONLY. A self-signed certificate for localhost / 127.0.0.1, used by the SMTP sink in tests.
 * It protects nothing; the key is public on purpose. Generated with:
 *   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 36500 -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
 */
export const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBmzCCAUGgAwIBAgIUTGqBznFIRWnvbBtDEhqH//IHJecwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIyMzA5MDExMloYDzIxMjYxMTI5
MDkwMTEyWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARhZLrtD5xw85as9C/2Lfmv+uHLY1eLzH3auD3CcIHoHv0yGR16qgJG
P1SeS2mvF6pcrhG4CC6owFFvvgTfplRWo28wbTAdBgNVHQ4EFgQUq4L7ice3HEKC
JNc3GscRXQ/6HSIwHwYDVR0jBBgwFoAUq4L7ice3HEKCJNc3GscRXQ/6HSIwDwYD
VR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYIKoZI
zj0EAwIDSAAwRQIhAPTrK8dz8P19n1lwYZEEis/B1UNgwC9rkKPy04w18SOrAiAY
uYWsmUnUE6BjE+Bu6h1rq6C4bNkJizm+bajI3CRk5g==
-----END CERTIFICATE-----`;

export const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgvE3klXL4xuOEtJ9j
3HEChpKGbCeZ9CBW9phbwV+hRAyhRANCAARhZLrtD5xw85as9C/2Lfmv+uHLY1eL
zH3auD3CcIHoHv0yGR16qgJGP1SeS2mvF6pcrhG4CC6owFFvvgTfplRW
-----END PRIVATE KEY-----`;
