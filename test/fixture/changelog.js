//liquibase formatted mongodb

//changeset platform:001-users
db.createCollection("users")
db.getCollection("users").createIndex({"email":1}, {"unique":true, "name":"users_email_unique"})
