# Domain SDK

`@scwrap/domain` is a private workspace package, not a published SDK. It owns the Effect Definition, schema-checked execution, shared errors and Capability ports. It depends only on exact `effect@4.2.0`.

Use `Scraper.make`, `Scraper.layer`, `Scraper.run` and `Scraper.rpc` here. An Implementation is the Definition's native Effect Layer, built with `Scraper.layer`; its requirements declare the capabilities the importing application must provide. `@scwrap/domain/testing` exports the test kit, `FakeSite` and `ScraperTest.run`. The domain package has no deployment descriptors, bundler, Cloudflare configuration or instance credentials.

Deployment composition imports a Scraper and `@scwrap/deploy`; the Scraper never imports the deployment SDK. See [how to bundle Collections locally](../deploy/README.md#compose-and-build) and the [Domain docs](https://scwrap.dev/domain/overview).
