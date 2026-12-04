FROM almalinux:10 AS osg-certs
RUN dnf install -y https://repo.osg-htc.org/osg/25-main/osg-25-main-el10-release-latest.rpm && \
    dnf install -y osg-ca-certs && \
    dnf clean all

FROM cgr.dev/chainguard/wolfi-base:latest

RUN apk --no-cache add nodejs npm ca-certificates

WORKDIR /app
COPY . ./
RUN npm install && npm run build && npm prune --omit=dev && apk --no-cache upgrade

# fts4-mcp.cern.ch has a CERN Grid CA certificate.
COPY --from=osg-certs /etc/grid-security/certificates/ /etc/grid-security/certificates/

ENV X509_USER_PROXY=/etc/grid-security-ro/x509up
ENV X509_CERT_DIR=/etc/grid-security/certificates

EXPOSE 8000

ENTRYPOINT ["node", "dist/index.js"]
