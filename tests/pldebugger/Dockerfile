# A PostgreSQL with the extension that steps through functions, which the usual image does not have.
FROM ubuntu:24.04 AS build
RUN apt-get update -q && apt-get install -yq --no-install-recommends postgresql-16 postgresql-server-dev-16 make gcc libc6-dev libkrb5-dev
ADD https://codeload.github.com/EnterpriseDB/pldebugger/tar.gz/refs/tags/v1.9 /src.tgz
RUN mkdir /src && tar xzf /src.tgz -C /src --strip-components 1 && make -C /src USE_PGXS=1 with_llvm=no install DESTDIR=/out

FROM ubuntu:24.04
RUN apt-get update -q && apt-get install -yq --no-install-recommends postgresql-16 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/ /
USER postgres
ENV PATH=/usr/lib/postgresql/16/bin:$PATH
RUN echo testpw > /tmp/pw && initdb -D /tmp/data -A scram-sha-256 --pwfile=/tmp/pw && echo "host all all all scram-sha-256" >> /tmp/data/pg_hba.conf
EXPOSE 5432
CMD ["postgres", "-D", "/tmp/data", "-c", "listen_addresses=*", "-c", "shared_preload_libraries=plugin_debugger"]
