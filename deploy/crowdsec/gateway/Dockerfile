FROM golang:1-alpine@sha256:116c17d8c68fa18fe4d06e6701246279c4640780f2b45d91282fa33b3bc8e3b1 AS build
ENV CGO_ENABLED=0 GOMAXPROCS=2 GOTOOLCHAIN=local
WORKDIR /src
COPY go.mod *.go ./
RUN --mount=type=cache,target=/root/.cache/go-build go test -count=1 ./... && go build -trimpath -ldflags="-s -w" -o /gateway .

FROM scratch
COPY --from=build /gateway /gateway
USER 65532:65532
ENTRYPOINT ["/gateway"]
