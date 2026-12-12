FROM node:22-alpine
WORKDIR /app
COPY services/supply/package.json ./package.json
RUN npm install --omit=dev
COPY services/supply/src ./src
EXPOSE 3002
CMD ["npm", "start"]
