FROM node:20-alpine
WORKDIR /app
RUN npm install --no-save express@5.3.0 multer@2.5.0
COPY server.mjs .
EXPOSE 4001
CMD ["node", "server.mjs"]
