FROM almalinux:10 AS osg-certs
RUN dnf install -y https://repo.osg-htc.org/osg/25-main/osg-25-main-el10-release-latest.rpm && \
    dnf install -y osg-ca-certs && \
    dnf clean all

# fts-mcp is not on PyPI: install the pinned release from CERN GitLab (git is only needed here).
FROM python:3.13-slim AS build
ARG FTS_MCP_REF=v0.10.0
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir --prefix=/install \
    "cern-fts-mcp @ git+https://gitlab.cern.ch/fts/fts-mcp.git@${FTS_MCP_REF}"

FROM python:3.13-slim
COPY --from=build /install /usr/local
COPY --from=osg-certs /etc/grid-security/certificates/ /etc/grid-security/certificates/
COPY delegate_loop.py /app/delegate_loop.py

ENV X509_USER_PROXY=/etc/grid-security-ro/x509up
ENV X509_CERT_DIR=/etc/grid-security/certificates
ENV PYTHONUNBUFFERED=1

USER 65534
ENTRYPOINT ["python3", "/app/delegate_loop.py"]
