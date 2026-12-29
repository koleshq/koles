export APP_KOLES_AUTH_SECRET="$(derive_entropy "${app_entropy_identifier}-auth-secret")"
export APP_KOLES_POSTGRES_PASSWORD="$(derive_entropy "${app_entropy_identifier}-postgres-password")"
